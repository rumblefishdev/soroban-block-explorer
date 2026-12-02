import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../lib/app.js';
import { validateConfig, type EnvironmentConfig } from '../lib/types.js';

// Guards the testnet environment (task 0553): it reads SDF's public data lake,
// so it must deploy no VPC, ledger bucket or Galexie, ring the indexer on a
// schedule, alarm on a stall, and point every Lambda at the `testnet`
// database. Synthesised from envs/testnet.json without bundling the Rust
// Lambdas.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const testnet = require('../../envs/testnet.json') as EnvironmentConfig;
const production = require('../../envs/production.json') as EnvironmentConfig;

type Resource = { Type: string; Properties: Record<string, unknown> };
type Templates = Record<string, Record<string, Resource>>;

// Each synth writes into its own directory: CDK reads CDK_OUTDIR per app.
function synth(config: EnvironmentConfig): Templates {
  const out = mkdtempSync(join(tmpdir(), 'testnet-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({ config, cargoWorkspacePath: resolve(here, '../../..') });
  const templates: Templates = {};
  for (const file of readdirSync(out)) {
    const match = /^Explorer-[a-z]+-(\w+)\.template\.json$/.exec(file);
    if (match?.[1]) {
      templates[match[1]] = JSON.parse(readFileSync(join(out, file), 'utf8'))
        .Resources as Record<string, Resource>;
    }
  }
  return templates;
}

// The reset runbook pauses the indexer (concurrency 0) and its last step
// resumes it (1); both states are synthesized, whatever the committed one is.
let templates: Templates = {};
let paused: Templates = {};
let resumed: Templates = {};
const ofType = (stack: string, type: string, from = templates): Resource[] =>
  Object.values(from[stack] ?? {}).filter((r) => r.Type === type);
// The indexer's consumer of its ingest queue (the enrichment worker has its own).
const ingestConsumers = (from: Templates): Resource[] =>
  ofType('Compute', 'AWS::Lambda::EventSourceMapping', from).filter((m) =>
    JSON.stringify(m.Properties['EventSourceArn']).includes('LedgerIngestQueue')
  );

beforeAll(() => {
  templates = synth(testnet);
  paused = synth({ ...testnet, indexerLambdaConcurrency: 0 });
  resumed = synth({ ...testnet, indexerLambdaConcurrency: 1 });
});

describe('testnet environment', () => {
  it('deploys no Galexie, ledger bucket, VPC or ClickHouse DNS record', () => {
    expect(Object.keys(templates).sort()).toEqual([
      'ApiGateway',
      'CloudWatch',
      'Compute',
      'Delivery',
      'Observability',
    ]);
  });

  it('points every Lambda at the testnet database and the indexer at the lake', () => {
    const env: Record<string, Record<string, string>> = Object.fromEntries(
      ofType('Compute', 'AWS::Lambda::Function').map((f) => [
        f.Properties['FunctionName'] as string,
        (f.Properties['Environment'] as { Variables: Record<string, string> })
          .Variables,
      ])
    );
    for (const vars of Object.values(env)) {
      expect(vars['CLICKHOUSE_DATABASE']).toBe('testnet');
      expect(vars['STELLAR_NETWORK_PASSPHRASE']).toBe(
        'Test SDF Network ; September 2015'
      );
    }
    const indexer = env['testnet-soroban-explorer-indexer'];
    expect(indexer?.['BUCKET_NAME']).toBe('aws-public-blockchain');
    // The indexer paces itself through its own queue.
    expect(indexer?.['INGEST_QUEUE_URL']).toBeDefined();
    expect(indexer?.['PUBLIC_ARCHIVE_PREFIX']).toBe(
      testnet.publicArchivePrefix
    );
    expect(env['testnet-soroban-explorer-api']?.['PUBLIC_ARCHIVE_PREFIX']).toBe(
      testnet.publicArchivePrefix
    );
  });

  it('gives only the API the verifier service (task 0639)', () => {
    const env: Record<string, Record<string, string>> = Object.fromEntries(
      ofType('Compute', 'AWS::Lambda::Function').map((f) => [
        f.Properties['FunctionName'] as string,
        (f.Properties['Environment'] as { Variables: Record<string, string> })
          .Variables,
      ])
    );
    for (const [name, vars] of Object.entries(env)) {
      expect(vars['SOURCE_VERIFICATION_API_URL']).toBe(
        name === 'testnet-soroban-explorer-api'
          ? testnet.sourceVerificationApiUrl
          : undefined
      );
    }
    expect(testnet.sourceVerificationApiUrl).toMatch(/^https:\/\//);
  });

  it('gives production no verifier service (task 0639)', () => {
    const functions = ofType(
      'Compute',
      'AWS::Lambda::Function',
      synth(production)
    );
    const api = functions.find(
      (f) => f.Properties['FunctionName'] === 'production-soroban-explorer-api'
    );
    expect(api).toBeDefined();
    for (const f of functions) {
      const env = f.Properties['Environment'] as
        | { Variables: Record<string, string> }
        | undefined;
      if (env === undefined) continue;
      expect(env.Variables['SOURCE_VERIFICATION_API_URL']).toBeUndefined();
    }
  });

  it('paused: no queue consumer, no keepalive', () => {
    expect(ingestConsumers(paused)).toHaveLength(0);
    const [keepalive] = ofType('Compute', 'AWS::Scheduler::Schedule', paused);
    expect(keepalive?.Properties['State']).toBe('DISABLED');
  });

  it('once resumed, wakes the indexer once a minute and publishes no S3 events', () => {
    const schedules = ofType('Compute', 'AWS::Scheduler::Schedule', resumed);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]?.Properties['State']).toBe('ENABLED');
    expect(schedules[0]?.Properties['ScheduleExpression']).toBe(
      'rate(1 minute)'
    );
    expect(JSON.stringify(schedules[0]?.Properties['Target'])).toContain(
      'keepalive'
    );
    expect(ingestConsumers(resumed)).toHaveLength(1);
    expect(ofType('Compute', 'AWS::SNS::Topic', resumed)).toHaveLength(0);
  });

  it('alarms on a stall instead of on Galexie, and leaves the cost monitor to production', () => {
    const names = ofType('CloudWatch', 'AWS::CloudWatch::Alarm').map(
      (a) => a.Properties['AlarmName']
    );
    expect(names).toContain('testnet-ingestion-stall');
    expect(names).not.toContain('testnet-galexie-ingestion-lag');
    expect(names).not.toContain('testnet-galexie-ephemeral-storage');
    expect(ofType('CloudWatch', 'AWS::CE::AnomalyMonitor')).toHaveLength(0);
  });

  // Tasks 0674 and 0672: the stall alarm is the one ingestion alarm in both
  // environments, the alarms that paged on healthy ingestion or could not
  // fire are gone, and Galexie's memory is a panel, not an alarm.
  it('gives both environments the same stall alarm and none of the removed ones', () => {
    const prod = synth(production);
    const alarms = (from: Templates) =>
      ofType('CloudWatch', 'AWS::CloudWatch::Alarm', from);
    const named = (from: Templates, name: string) =>
      alarms(from).find((a) => a.Properties['AlarmName'] === name);
    for (const [env, from] of [
      ['testnet', templates],
      ['production', prod],
    ] as const) {
      const stall = named(from, `${env}-ingestion-stall`);
      expect(stall?.Properties).toMatchObject({
        MetricName: 'IngestionLagSeconds',
        Statistic: 'Maximum',
        Period: 60,
        Threshold: 60,
        EvaluationPeriods: 3,
        DatapointsToAlarm: 3,
        TreatMissingData: 'breaching',
      });
      // Every alarm pages and recovers in Slack: one alarm losing its
      // actions would go silent with nothing else noticing.
      for (const alarm of alarms(from)) {
        expect(alarm.Properties['AlarmActions']).toEqual([
          { Ref: expect.stringMatching(/^AlarmTopic/) },
        ]);
        expect(alarm.Properties['OKActions']).toEqual(
          alarm.Properties['AlarmActions']
        );
      }
      const names = alarms(from).map((a) => a.Properties['AlarmName']);
      for (const gone of [
        'galexie-ingestion-lag',
        'ingestion-backlog-age',
        'ledger-processor-error-rate',
        'galexie-memory',
      ]) {
        expect(names).not.toContain(`${env}-${gone}`);
      }
      const worker = named(from, `${env}-enrichment-worker-error-rate`);
      expect(worker?.Properties).toMatchObject({
        Namespace: 'AWS/Lambda',
        MetricName: 'Errors',
        Threshold: 0,
      });
      expect(worker?.Properties['Metrics']).toBeUndefined();
    }
    expect(named(prod, 'production-galexie-ephemeral-storage')).toBeDefined();
    const dashboard = (from: Templates) =>
      JSON.stringify(ofType('CloudWatch', 'AWS::CloudWatch::Dashboard', from));
    expect(dashboard(prod)).toContain('MemoryUtilization');
    expect(dashboard(templates)).not.toContain('MemoryUtilization');
  });

  // Task 0673: Container Insights is off, and Galexie's disk alarm reads the
  // metric its own sidecar prints, under the name the sidecar prints.
  it("feeds production's disk alarm from Galexie's sidecar, not Container Insights", () => {
    const prod = synth(production);
    const [cluster] = ofType('Ingestion', 'AWS::ECS::Cluster', prod);
    expect(cluster?.Properties['ClusterSettings']).toEqual([
      { Name: 'containerInsights', Value: 'disabled' },
    ]);
    const live = ofType('Ingestion', 'AWS::ECS::TaskDefinition', prod).find(
      (t) => t.Properties['Family'] === 'production-galexie-live'
    );
    const containers = live?.Properties['ContainerDefinitions'] as Array<
      Record<string, unknown>
    >;
    const sidecar = containers.find((c) => c['Name'] === 'DiskMetrics');
    expect(sidecar).toMatchObject({
      Essential: false,
      RestartPolicy: { Enabled: true },
      ReadonlyRootFilesystem: true,
    });
    const script = (sidecar?.['Command'] as string[]).join(' ');
    const alarm = ofType('CloudWatch', 'AWS::CloudWatch::Alarm', prod).find(
      (a) =>
        a.Properties['AlarmName'] === 'production-galexie-ephemeral-storage'
    );
    expect(alarm?.Properties).toMatchObject({
      Threshold: 60,
      Statistic: 'Maximum',
      Period: 300,
      Dimensions: [{ Name: 'Environment', Value: 'production' }],
    });
    expect(alarm?.Properties['Metrics']).toBeUndefined();
    for (const name of [
      alarm?.Properties['Namespace'],
      alarm?.Properties['MetricName'],
    ]) {
      expect(script).toContain(`"${name as string}"`);
    }
  });

  // The indexer wakes itself through its own queue; AWS's loop guard would
  // drop every 17th hop of that chain, so it is off for this function only
  // and a runaway alarm takes its place.
  it('lets the self-paced indexer loop, and alarms if its wake-ups multiply', () => {
    const indexer = ofType('Compute', 'AWS::Lambda::Function', resumed).find(
      (f) => f.Properties['FunctionName'] === 'testnet-soroban-explorer-indexer'
    );
    expect(indexer?.Properties['RecursiveLoop']).toBe('Allow');
    const others = ofType('Compute', 'AWS::Lambda::Function', resumed).filter(
      (f) => f !== indexer
    );
    for (const f of others) {
      expect(f.Properties['RecursiveLoop']).toBeUndefined();
    }
    const names = ofType('CloudWatch', 'AWS::CloudWatch::Alarm').map(
      (a) => a.Properties['AlarmName']
    );
    expect(names).toContain('testnet-indexer-runaway-wakeups');
  });

  it('refuses a lake folder next to an own ledger bucket', () => {
    expect(() =>
      validateConfig({ ...testnet, ledgerSource: 'galexie' })
    ).toThrow(/publicArchivePrefix is read only with ledgerSource/);
  });
});

// One failed reconcile on testnet (2026-11-03) also paged production: a metric
// filter's metric carries no dimension, so a shared name is one shared series.
describe('terminal indexer failure metric', () => {
  const namespaceOf = (from: Templates): string => {
    const filter = Object.values(from['CloudWatch'] ?? {}).find(
      (r) =>
        r.Type === 'AWS::Logs::MetricFilter' &&
        JSON.stringify(r.Properties).includes('indexer_failure')
    );
    if (!filter) throw new Error('no indexer_failure metric filter');
    const [transformation] = filter.Properties['MetricTransformations'] as {
      MetricNamespace: string;
    }[];
    return transformation?.MetricNamespace ?? '';
  };

  it('is a separate series on each network', () => {
    expect(namespaceOf(templates)).not.toBe(namespaceOf(synth(production)));
  });
});
