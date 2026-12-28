import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import type { EnvironmentConfig } from '../../types.js';

// The enrichment worker's serve on ch-prod-01 (task 0695): the role must take
// only the worker's certificate, never the indexer's or Galexie's, allow only
// receiving and deleting on the enrichment queue, and only from the box.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const production =
  require('../../../../envs/production.json') as EnvironmentConfig;
const testnet = require('../../../../envs/testnet.json') as EnvironmentConfig;

type Statement = {
  Action: string | string[];
  Resource: unknown;
  Condition?: Record<string, Record<string, unknown>>;
};
type Resource = { Type: string; Properties: Record<string, unknown> };

function synth(config: EnvironmentConfig): string[] {
  const out = mkdtempSync(join(tmpdir(), 'enrichment-box-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({ config, cargoWorkspacePath: resolve(here, '../../../../..') });
  return readdirSync(out).map((f) => join(out, f));
}

let resources: Record<string, Resource> = {};
let role: Resource | undefined;
let statements: Statement[] = [];
let testnetFiles: string[] = [];

beforeAll(() => {
  const file = synth(production).find((f) =>
    f.endsWith('Explorer-production-EnrichmentBox.template.json')
  );
  expect(file).toBeDefined();
  resources = JSON.parse(readFileSync(file as string, 'utf8')).Resources;
  role = Object.values(resources).find(
    (r) =>
      r.Type === 'AWS::IAM::Role' &&
      r.Properties['RoleName'] === 'production-enrichment-box'
  );
  statements = (
    role?.Properties['Policies'] as {
      PolicyDocument: { Statement: Statement[] };
    }[]
  ).flatMap((p) => p.PolicyDocument.Statement);
  testnetFiles = synth(testnet);
});

it("the role trusts only the worker's CN through its own anchor", () => {
  const trust = JSON.stringify(role?.Properties['AssumeRolePolicyDocument']);
  expect(trust).toContain(
    '"aws:PrincipalTag/x509Subject/CN":"enrichment-box-production"'
  );
  expect(trust).not.toContain('indexer-box-production');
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

it('allows only receiving and deleting on the enrichment queue', () => {
  expect(
    statements.map((s) => [[s.Action].flat().join(','), flat(s.Resource)])
  ).toEqual([
    [
      'sqs:ReceiveMessage,sqs:DeleteMessage',
      'arn:<AWS::Partition>:sqs:eu-central-1:<AWS::AccountId>:production-enrichment',
    ],
  ]);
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

it('testnet has no enrichment box stack', () => {
  expect(testnetFiles.some((f) => f.includes('EnrichmentBox'))).toBe(false);
});
