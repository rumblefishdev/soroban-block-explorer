import * as cdk from 'aws-cdk-lib';

import { validateConfig, type EnvironmentConfig } from './types.js';
import { NetworkStack } from './stacks/network-stack.js';
import { LedgerBucketStack } from './stacks/ledger-bucket-stack.js';
import { ComputeStack } from './stacks/compute-stack.js';
import { DeliveryStack } from './stacks/delivery-stack.js';
import { ApiGatewayStack } from './stacks/api-gateway-stack.js';
import { IngestionStack } from './stacks/ingestion-stack.js';
import { ObservabilityStack } from './stacks/observability-stack.js';
import { CloudWatchStack } from './stacks/cloudwatch-stack.js';
import { GalexieBoxStack } from './stacks/galexie-box-stack.js';
import { EnrichmentBoxStack } from './stacks/enrichment-box-stack.js';
import { IndexerBoxStack } from './stacks/indexer-box-stack.js';

export interface CreateAppOptions {
  readonly config: EnvironmentConfig;
  /** Absolute path to the directory containing the root Cargo.toml workspace. */
  readonly cargoWorkspacePath: string;
}

export function createApp({
  config,
  cargoWorkspacePath,
}: CreateAppOptions): void {
  validateConfig(config);

  const app = new cdk.App();

  const env: cdk.Environment = {
    account: process.env['CDK_DEFAULT_ACCOUNT'],
    region: config.awsRegion,
  };

  const prefix = `Explorer-${config.envName}`;

  // Our own ledger bucket, the Galexie writing it and the VPC Galexie runs
  // in exist only when this environment produces its ledgers itself; with
  // `public-lake` the indexer reads SDF's public bucket instead (task 0553).
  const ownsLedgers = config.ledgerSource === 'galexie';

  const network = ownsLedgers
    ? new NetworkStack(app, `${prefix}-Network`, { env, config })
    : undefined;

  const ledgerBucket = ownsLedgers
    ? new LedgerBucketStack(app, `${prefix}-LedgerBucket`, {
        env,
        config,
      })
    : undefined;

  const compute = new ComputeStack(app, `${prefix}-Compute`, {
    env,
    config,
    ledgerBucketArn: ledgerBucket?.bucket.bucketArn,
    ledgerBucketName: ledgerBucket?.bucket.bucketName,
    cargoWorkspacePath,
  });

  const ingestion =
    ledgerBucket && network
      ? new IngestionStack(app, `${prefix}-Ingestion`, {
          env,
          config,
          vpc: network.vpc,
          ecsSecurityGroup: network.ecsSecurityGroup,
          ledgerBucketArn: ledgerBucket.bucket.bucketArn,
          ledgerBucketName: ledgerBucket.bucket.bucketName,
        })
      : undefined;
  // CDK auto-detects dependencies from cross-stack references
  // (vpc, ecsSecurityGroup, bucket ARN/name).

  // Galexie on ch-prod-01 (task 0687): its bucket and Roles Anywhere role.
  if (config.galexieBox) {
    new GalexieBoxStack(app, `${prefix}-GalexieBox`, { env, config });
  }
  // The indexer's serve on ch-prod-01 (task 0692): its own Roles Anywhere role.
  if (config.indexerBox) {
    new IndexerBoxStack(app, `${prefix}-IndexerBox`, { env, config });
  }
  // The enrichment worker's serve on ch-prod-01 (task 0695): its own role.
  if (config.enrichmentBox) {
    new EnrichmentBoxStack(app, `${prefix}-EnrichmentBox`, { env, config });
  }

  // Edge protection is Cloudflare on the API hostname only (ADR 0048, task
  // 0302). There is no AWS WAF: the CLOUDFRONT-scoped WebACL stack that used to
  // live in us-east-1 and the REGIONAL one in ApiGatewayStack were both removed,
  // which also took the only cross-region reference in this app with them.
  const delivery = new DeliveryStack(app, `${prefix}-Delivery`, {
    env,
    config,
  });

  new ObservabilityStack(app, `${prefix}-Observability`, { env, config });

  const apiGateway = new ApiGatewayStack(app, `${prefix}-ApiGateway`, {
    env,
    config,
    apiFunction: compute.apiFunction,
  });
  apiGateway.addDependency(compute);

  const cloudWatch = new CloudWatchStack(app, `${prefix}-CloudWatch`, {
    env,
    config,
    apiFunction: compute.apiFunction,
    processorFunction: compute.processorFunction,
    ingestQueue: compute.ingestQueue,
    deadLetterQueue: compute.deadLetterQueue,
    enrichmentDlq: compute.enrichmentDlq,
    enrichmentWorkerFunction: compute.enrichmentWorkerFunction,
    galexieCluster: ingestion?.cluster,
    galexieService: ingestion?.liveService,
    restApi: apiGateway.api,
    spaDistributionDomainName: delivery.distribution.distributionDomainName,
  });
  cloudWatch.addDependency(apiGateway);

  // The Terraform state bucket of infra/cloudflare/ is no longer here: its
  // stack, Explorer-production-CloudflareBootstrap, is soroban-infrastructure's
  // cloudflare/state-bucket.yaml since task 0658.

  app.synth();
}
