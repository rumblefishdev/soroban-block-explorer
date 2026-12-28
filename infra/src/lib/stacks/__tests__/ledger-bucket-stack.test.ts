import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { createRequire } from 'module';
import { expect, it } from 'vitest';

import type { EnvironmentConfig } from '../../types.js';
import { LedgerBucketStack } from '../ledger-bucket-stack.js';

const production = createRequire(import.meta.url)(
  '../../../../envs/production.json'
) as EnvironmentConfig;

// An expired file cannot be restored (versioning is off), so a shorter or a
// second rule must fail here first. 30 days outlive the oldest of the four
// weekly ClickHouse backups (ADR 0006).
it('expires ledger files after 30 days, and nothing else', () => {
  const template = Template.fromStack(
    new LedgerBucketStack(new cdk.App(), 'LedgerBucket', { config: production })
  );
  const [bucket] = Object.values(template.findResources('AWS::S3::Bucket'));
  expect(bucket?.['Properties'].LifecycleConfiguration).toEqual({
    Rules: [{ ExpirationInDays: 30, Status: 'Enabled' }],
  });
  expect(bucket?.['Properties'].VersioningConfiguration).toBeUndefined();
});
