import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, expect, it } from 'vitest';

import { createApp } from '../lib/app.js';
import type { EnvironmentConfig } from '../lib/types.js';

// Galexie on ch-prod-01 (task 0687): the scratch bucket must ring nothing, the
// role must take only the box's certificate, never delete, and allow each
// action only from the box; the box runs the image the protocol watch checks.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const production = require('../../envs/production.json') as EnvironmentConfig;
const testnet = require('../../envs/testnet.json') as EnvironmentConfig;

type Resource = { Type: string; Properties: Record<string, unknown> };

function synth(config: EnvironmentConfig): string[] {
  const out = mkdtempSync(join(tmpdir(), 'galexie-box-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({ config, cargoWorkspacePath: resolve(here, '../../..') });
  return readdirSync(out).map((f) => join(out, f));
}

let resources: Record<string, Resource> = {};
let box: Resource[] = [];
let testnetFiles: string[] = [];
const ofType = (type: string) => box.filter((r) => r.Type === type);

beforeAll(() => {
  const file = synth(production).find((f) =>
    f.endsWith('Explorer-production-GalexieBox.template.json')
  );
  expect(file).toBeDefined();
  resources = JSON.parse(readFileSync(file as string, 'utf8')).Resources;
  box = Object.values(resources);
  testnetFiles = synth(testnet);
});

it('the bucket has no event notification', () => {
  const [bucket] = ofType('AWS::S3::Bucket');
  expect(bucket?.Properties['NotificationConfiguration']).toBeUndefined();
  expect(ofType('Custom::S3BucketNotifications')).toHaveLength(0);
});

it("the role trusts only the box's CN through its own anchor", () => {
  const [role] = ofType('AWS::IAM::Role').filter(
    (r) => r.Properties['RoleName'] === 'production-galexie-box'
  );
  const trust = JSON.stringify(role?.Properties['AssumeRolePolicyDocument']);
  expect(trust).toContain(
    '"aws:PrincipalTag/x509Subject/CN":"galexie-box-production"'
  );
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
  // Every statement, not just one: a statement without the condition would
  // let a leaked session write from anywhere.
  type Statement = { Condition?: { IpAddress?: Record<string, unknown> } };
  const statements = (
    role?.Properties['Policies'] as {
      PolicyDocument: { Statement: Statement[] };
    }[]
  ).flatMap((p) => p.PolicyDocument.Statement);
  expect(statements.length).toBeGreaterThan(0);
  for (const s of statements) {
    expect(s.Condition?.IpAddress?.['aws:SourceIp']).toBeDefined();
  }
  const policies = JSON.stringify(role?.Properties['Policies']);
  expect(policies).not.toContain('s3:DeleteObject');
  expect(policies).not.toContain('"Resource":"*"');
  // Overlap (writesLedgerBucket in production.json): the ECS bucket too.
  expect(policies).toContain('production-stellar-ledger-data');
});

// The protocol watch reads only the ECS task definition's digest: bumping ECS
// alone would clear its alarm while the box stays on the old core.
it("the box runs the ECS task definition's image", () => {
  const compose = readFileSync(
    resolve(here, '../../../docker-compose.galexie.yml'),
    'utf8'
  );
  const digests = [
    ...compose.matchAll(
      /image: stellar\/stellar-galexie@(sha256:[0-9a-f]{64})/g
    ),
  ].map((m) => m[1]);
  expect(digests).toEqual([production.galexieImageTag]);
});

it('testnet has no box stack', () => {
  expect(testnetFiles.some((f) => f.includes('GalexieBox'))).toBe(false);
});
