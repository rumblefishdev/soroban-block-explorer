import { mkdtempSync, readdirSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, expect, it } from 'vitest';

import { createApp } from '../lib/app.js';
import type { EnvironmentConfig } from '../lib/types.js';

// Galexie on ch-prod-01 (task 0687): the box's bucket must ring nothing, and
// its role must take only the box's certificate, write only that bucket and
// only from the box.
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

let box: Resource[] = [];
let testnetFiles: string[] = [];
const ofType = (type: string) => box.filter((r) => r.Type === type);

beforeAll(() => {
  const file = synth(production).find((f) =>
    f.endsWith('Explorer-production-GalexieBox.template.json')
  );
  expect(file).toBeDefined();
  box = Object.values(
    JSON.parse(readFileSync(file as string, 'utf8')).Resources
  ) as Resource[];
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
  expect(trust).toContain('aws:SourceArn');
  const policies = JSON.stringify(role?.Properties['Policies']);
  expect(policies).toContain('aws:SourceIp');
  expect(policies).not.toContain('s3:DeleteObject');
  expect(policies).not.toContain('"Resource":"*"');
  // Overlap (writesLedgerBucket in production.json): the ECS bucket too.
  expect(policies).toContain('production-stellar-ledger-data');
});

it('testnet has no box stack', () => {
  expect(testnetFiles.some((f) => f.includes('GalexieBox'))).toBe(false);
});
