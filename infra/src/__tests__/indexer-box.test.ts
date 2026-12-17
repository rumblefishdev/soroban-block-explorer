import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, expect, it } from 'vitest';

import { createApp } from '../lib/app.js';
import { INDEXER_METRIC_NAMESPACE } from '../lib/stacks/indexer-box-stack.js';
import { validateConfig, type EnvironmentConfig } from '../lib/types.js';

// The indexer's serve on ch-prod-01 (task 0692): the role must take only the
// indexer's certificate, never Galexie's, allow each action only from the box,
// write nothing to the ledger bucket, and publish only to the namespace the
// stall alarm reads.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const production = require('../../envs/production.json') as EnvironmentConfig;
const testnet = require('../../envs/testnet.json') as EnvironmentConfig;

type Statement = {
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
type Resource = { Type: string; Properties: Record<string, unknown> };

function synth(config: EnvironmentConfig): string[] {
  const out = mkdtempSync(join(tmpdir(), 'indexer-box-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({ config, cargoWorkspacePath: resolve(here, '../../..') });
  return readdirSync(out).map((f) => join(out, f));
}

let resources: Record<string, Resource> = {};
let role: Resource | undefined;
let statements: Statement[] = [];
let testnetFiles: string[] = [];

beforeAll(() => {
  const file = synth(production).find((f) =>
    f.endsWith('Explorer-production-IndexerBox.template.json')
  );
  expect(file).toBeDefined();
  resources = JSON.parse(readFileSync(file as string, 'utf8')).Resources;
  role = Object.values(resources).find(
    (r) =>
      r.Type === 'AWS::IAM::Role' &&
      r.Properties['RoleName'] === 'production-indexer-box'
  );
  statements = (
    role?.Properties['Policies'] as {
      PolicyDocument: { Statement: Statement[] };
    }[]
  ).flatMap((p) => p.PolicyDocument.Statement);
  testnetFiles = synth(testnet);
});

const actions = (s: Statement) => [s.Action].flat();

it("the role trusts only the indexer's CN through its own anchor", () => {
  const trust = JSON.stringify(role?.Properties['AssumeRolePolicyDocument']);
  expect(trust).toContain(
    '"aws:PrincipalTag/x509Subject/CN":"indexer-box-production"'
  );
  expect(trust).not.toContain('galexie-box-production');
  const [anchorId] =
    Object.entries(resources).find(
      ([, r]) => r.Type === 'AWS::RolesAnywhere::TrustAnchor'
    ) ?? [];
  expect(anchorId).toBeDefined();
  expect(trust).toContain(
    JSON.stringify({
      'aws:SourceArn': { 'Fn::GetAtt': [anchorId, 'TrustAnchorArn'] },
    }).slice(1, -1)
  );
});

// A template value as a string: `{"Fn::Join": ["", [...]]}` joined, refs as
// `<Ref>`, so an ARN compares as one string.
function flat(v: unknown): string {
  if (typeof v === 'string') return v;
  const o = v as Record<string, unknown>;
  if (o['Ref']) return `<${o['Ref'] as string}>`;
  const [sep, parts] = o['Fn::Join'] as [string, unknown[]];
  return parts.map(flat).join(sep);
}

it('allows exactly these actions on exactly these resources', () => {
  expect(
    statements.map((s) => [actions(s).join(','), flat(s.Resource)]).sort()
  ).toEqual(
    [
      ['cloudwatch:PutMetricData', '*'],
      [
        's3:GetObject',
        'arn:<AWS::Partition>:s3:::production-stellar-ledger-data/*',
      ],
      [
        's3:ListBucket',
        'arn:<AWS::Partition>:s3:::production-stellar-ledger-data',
      ],
      [
        'sqs:SendMessage',
        'arn:<AWS::Partition>:sqs:eu-central-1:<AWS::AccountId>:production-enrichment',
      ],
    ].sort()
  );
  // Nothing beside the one inline policy: no managed or separate policy.
  expect(role?.Properties['ManagedPolicyArns']).toBeUndefined();
  expect(
    Object.values(resources)
      .map((r) => r.Type)
      .filter((type) => type.startsWith('AWS::IAM::'))
  ).toEqual(['AWS::IAM::Role']);
});

it("every statement is allowed only from the box's IP", () => {
  for (const s of statements) {
    expect(flat(s.Condition?.['IpAddress']?.['aws:SourceIp'])).toMatch(
      /^<SsmParameterValuesorobanproductionchip\w+Parameter>\/32$/
    );
  }
});

it('publishes metrics only to the namespace the stall alarm reads', () => {
  const cw = statements.find((s) => s.Action === 'cloudwatch:PutMetricData');
  expect(cw?.Condition?.['StringEquals']).toEqual({
    'cloudwatch:namespace': INDEXER_METRIC_NAMESPACE,
  });
});

// The literal the Rust indexer publishes under. A rename there would leave the
// role publishing nowhere and the stall alarm, BREACHING on missing data,
// firing.
it('the namespace is the one the indexer emits', () => {
  const crate = resolve(here, '../../../crates/indexer/src');
  const sources = readdirSync(crate, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.rs'))
    .map((f) => readFileSync(join(crate, f), 'utf8'));
  expect(sources.some((s) => s.includes(`"${INDEXER_METRIC_NAMESPACE}"`))).toBe(
    true
  );
});

it("a CN shared with Galexie's role fails the synth", () => {
  const shared: EnvironmentConfig = {
    ...production,
    indexerBox: {
      certificateCn: 'galexie-box-production',
      boxIpParameter: '/soroban/production/ch-ip',
    },
  };
  expect(() => validateConfig(shared)).toThrow(/indexerBox.certificateCn/);
});

it('testnet has no indexer box stack', () => {
  expect(testnetFiles.some((f) => f.includes('IndexerBox'))).toBe(false);
});
