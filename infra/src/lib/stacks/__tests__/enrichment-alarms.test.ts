import { mkdtempSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { expect, it } from 'vitest';

import { createApp } from '../../app.js';
import type { EnvironmentConfig } from '../../types.js';

// The stall alarm and Compute both name the queue by `enrichmentQueueName`.
// The full synth stays: it checks that the alarm reads the queue Compute
// creates, and its threshold against that queue's redrive.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

type Resource = { Type: string; Properties: Record<string, unknown> };

function synth(env: string): (stack: string) => Resource[] {
  const out = mkdtempSync(join(tmpdir(), 'enrichment-alarms-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({
    config: require(`../../../../envs/${env}.json`) as EnvironmentConfig,
    cargoWorkspacePath: resolve(here, '../../../../..'),
  });
  return (stack) =>
    Object.values(
      JSON.parse(
        readFileSync(
          join(out, `Explorer-${env}-${stack}.template.json`),
          'utf8'
        )
      ).Resources
    );
}

it.each(['production', 'testnet'])(
  'pages when nobody works the enrichment queue of %s, not on a failing message',
  (env) => {
    const resources = synth(env);
    const alarm = resources('CloudWatch').find(
      (r) => r.Properties['AlarmName'] === `${env}-enrichment-stall`
    );
    expect(alarm?.Properties).toMatchObject({
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
    // A metric with a label synthesizes as a list of one.
    const [{ MetricStat }] = alarm?.Properties['Metrics'] as [
      {
        MetricStat: { Metric: { Dimensions: [{ Value: string }] } };
      }
    ];
    expect(MetricStat).toMatchObject({
      Metric: {
        Namespace: 'AWS/SQS',
        MetricName: 'ApproximateAgeOfOldestMessage',
        Dimensions: [{ Name: 'QueueName' }],
      },
      Stat: 'Maximum',
    });
    const [dimension] = MetricStat.Metric.Dimensions;
    const queue = resources('Compute').find(
      (r) =>
        r.Type === 'AWS::SQS::Queue' &&
        r.Properties['QueueName'] === dimension.Value
    );
    expect(queue).toBeDefined();

    // A failing message reaches this age on its way to the DLQ, which has an
    // alarm of its own.
    const { maxReceiveCount } = queue?.Properties['RedrivePolicy'] as {
      maxReceiveCount: number;
    };
    const visibility = queue?.Properties['VisibilityTimeout'] as number;
    expect(alarm?.Properties['Threshold']).toBeGreaterThan(
      maxReceiveCount * visibility
    );
  }
);
