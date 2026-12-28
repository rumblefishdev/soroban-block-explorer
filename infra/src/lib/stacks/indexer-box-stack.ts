import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rolesanywhere from 'aws-cdk-lib/aws-rolesanywhere';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

import type { EnvironmentConfig } from '../types.js';
import { enrichmentQueueName } from '../enrichment-queue.js';

const here = dirname(fileURLToPath(import.meta.url));
// The CA that signs the box's mTLS client certificates, as GalexieBox's.
const CA_CERT = resolve(here, '../../../../infra-hetzner/ca/ca.crt');

const SESSION_SECONDS = 12 * 3600;

/**
 * What the indexer publishes `IngestionLagSeconds` to and `<env>-ingestion-stall`
 * reads (`ingestion-alarms.ts`; the literal in `crates/indexer`).
 */
export const INDEXER_METRIC_NAMESPACE = 'SorobanBlockExplorer/Indexer';

export interface IndexerBoxStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/**
 * The explorer indexer's `serve` on ch-prod-01 (task 0692): the role it reads
 * the ledger bucket, fills the enrichment queue and publishes its lag with,
 * through IAM Roles Anywhere. Its own anchor and CN, not Galexie's: Galexie's
 * container mounts its own key, and the CN is what keeps one from taking the
 * other's role. Never delete this stack while the indexer runs on the box.
 */
export class IndexerBoxStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: IndexerBoxStackProps) {
    super(scope, id, props);
    const { config } = props;
    const box = config.indexerBox;
    if (!box) throw new Error('IndexerBoxStack needs config.indexerBox');
    const name = `${config.envName}-indexer-box`;

    const anchor = new rolesanywhere.CfnTrustAnchor(this, 'TrustAnchor', {
      name,
      enabled: true,
      source: {
        sourceType: 'CERTIFICATE_BUNDLE',
        sourceData: { x509CertificateData: readFileSync(CA_CERT, 'utf8') },
      },
    });

    // As in GalexieBox: the IP stays out of this public repo, and after the
    // parameter changes this stack must be redeployed.
    const boxIp = ssm.StringParameter.valueForStringParameter(
      this,
      box.boxIpParameter
    );
    const fromBox = {
      IpAddress: { 'aws:SourceIp': cdk.Fn.join('', [boxIp, '/32']) },
    };

    const ledgerBucket = s3.Bucket.fromBucketName(
      this,
      'LedgerBucket',
      `${config.envName}-stellar-ledger-data`
    );
    // By name, not a Compute prop: a cross-stack reference would export it.
    const enrichmentQueueArn = this.formatArn({
      service: 'sqs',
      resource: enrichmentQueueName(config),
    });

    const role = new iam.CfnRole(this, 'Role', {
      roleName: name,
      description:
        "The indexer's serve on ch-prod-01 through IAM Roles Anywhere: reads ledger files, fills the enrichment queue, publishes its lag, from the box's IP only (task 0692).",
      maxSessionDuration: SESSION_SECONDS,
      assumeRolePolicyDocument: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [
              new iam.ServicePrincipal('rolesanywhere.amazonaws.com'),
            ],
            actions: [
              'sts:AssumeRole',
              'sts:TagSession',
              'sts:SetSourceIdentity',
            ],
            conditions: {
              StringEquals: {
                'aws:PrincipalTag/x509Subject/CN': box.certificateCn,
              },
              ArnEquals: { 'aws:SourceArn': anchor.attrTrustAnchorArn },
            },
          }),
        ],
      }),
      policies: [
        {
          policyName: 'index-ledgers',
          policyDocument: new iam.PolicyDocument({
            statements: [
              // HeadObject is authorized as GetObject.
              new iam.PolicyStatement({
                actions: ['s3:GetObject'],
                resources: [ledgerBucket.arnForObjects('*')],
                conditions: fromBox,
              }),
              // Without it a HEAD on a missing key answers 403, not 404, and
              // the indexer takes anything but 404 as an error: every poll at
              // the tip would fail.
              new iam.PolicyStatement({
                actions: ['s3:ListBucket'],
                resources: [ledgerBucket.bucketArn],
                conditions: fromBox,
              }),
              // Also authorizes SendMessageBatch, the call the indexer makes.
              new iam.PolicyStatement({
                actions: ['sqs:SendMessage'],
                resources: [enrichmentQueueArn],
                conditions: fromBox,
              }),
              // PutMetricData takes no resource; the namespace is the scope.
              new iam.PolicyStatement({
                actions: ['cloudwatch:PutMetricData'],
                resources: ['*'],
                conditions: {
                  ...fromBox,
                  StringEquals: {
                    'cloudwatch:namespace': INDEXER_METRIC_NAMESPACE,
                  },
                },
              }),
            ],
          }),
        },
      ],
    });

    const profile = new rolesanywhere.CfnProfile(this, 'Profile', {
      name,
      enabled: true,
      roleArns: [role.attrArn],
      durationSeconds: SESSION_SECONDS,
    });

    cdk.Tags.of(this).add('Project', 'soroban-block-explorer');
    cdk.Tags.of(this).add('Environment', config.envName);
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    // What `aws_signing_helper` on the box is started with (the `ingestion`
    // Ansible role's inventory block).
    new cdk.CfnOutput(this, 'TrustAnchorArn', {
      value: anchor.attrTrustAnchorArn,
    });
    new cdk.CfnOutput(this, 'ProfileArn', { value: profile.attrProfileArn });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.attrArn });
  }
}
