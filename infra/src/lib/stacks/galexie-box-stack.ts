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

const here = dirname(fileURLToPath(import.meta.url));
// The CA that signs the box's mTLS client certificates; stellar-x402 anchors
// its Roles Anywhere on the same one (its infra/trust/soroban-internal-ca-2026.crt).
const CA_CERT = resolve(here, '../../../../infra-hetzner/ca/ca.crt');

const SESSION_SECONDS = 12 * 3600;

export interface GalexieBoxStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/**
 * Galexie on ch-prod-01 (task 0687): the role the box's Galexie writes ledger
 * files with, through IAM Roles Anywhere, and a scratch bucket for runs that
 * must not reach the indexer.
 *
 * The scratch bucket has NO event notification, on purpose: the production
 * ledger bucket's fires for any `.xdr.zst` key whatever its prefix, and both
 * our indexer and stellar-prices-api act on it, so a test file there would be
 * ingested twice.
 */
export class GalexieBoxStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: GalexieBoxStackProps) {
    super(scope, id, props);
    const { config } = props;
    const box = config.galexieBox;
    if (!box) throw new Error('GalexieBoxStack needs config.galexieBox');

    const bucket = new s3.Bucket(this, 'Bucket', {
      bucketName: `${config.envName}-galexie-box-ledgers`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(box.expireDays) }],
      // Scratch only. To drop it, remove it (and the role's statements on it)
      // from this stack and deploy: never delete the stack, which holds the
      // live role.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const anchor = new rolesanywhere.CfnTrustAnchor(this, 'TrustAnchor', {
      name: `${config.envName}-galexie-box`,
      enabled: true,
      source: {
        sourceType: 'CERTIFICATE_BUNDLE',
        sourceData: { x509CertificateData: readFileSync(CA_CERT, 'utf8') },
      },
    });

    // A session used anywhere but the box gets nothing. The IP stays out of
    // this public repo (SSM, read at deploy): after changing the parameter,
    // redeploy this stack, or every S3 call from the box gets 403.
    const boxIp = ssm.StringParameter.valueForStringParameter(
      this,
      box.boxIpParameter
    );
    const fromBox = {
      IpAddress: { 'aws:SourceIp': cdk.Fn.join('', [boxIp, '/32']) },
    };

    // The overlap (task 0687): the production ledger bucket too. Its
    // notification wakes the indexer and prices on each new key; a key the ECS
    // Galexie wrote first gets 412 and no event.
    const ledgerBucket = s3.Bucket.fromBucketName(
      this,
      'LedgerBucket',
      `${config.envName}-stellar-ledger-data`
    );
    const buckets = box.writesLedgerBucket ? [bucket, ledgerBucket] : [bucket];

    const role = new iam.CfnRole(this, 'Role', {
      roleName: `${config.envName}-galexie-box`,
      description:
        "Galexie on ch-prod-01 through IAM Roles Anywhere: reads and writes ledger files, from the box's IP only (task 0687).",
      maxSessionDuration: SESSION_SECONDS,
      // The CA signs every service's client certificate (the Lambdas', the
      // indexers', x402's), so only the box's CN, through this anchor.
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
          policyName: 'write-ledgers',
          // Galexie's `append`: a conditional PutObject (If-None-Match) and a
          // key listing to find where to resume. No delete.
          policyDocument: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['s3:PutObject', 's3:GetObject'],
                resources: buckets.map((b) => b.arnForObjects('*')),
                conditions: fromBox,
              }),
              new iam.PolicyStatement({
                actions: ['s3:ListBucket'],
                resources: buckets.map((b) => b.bucketArn),
                conditions: fromBox,
              }),
            ],
          }),
        },
      ],
    });

    const profile = new rolesanywhere.CfnProfile(this, 'Profile', {
      name: `${config.envName}-galexie-box`,
      enabled: true,
      roleArns: [role.attrArn],
      durationSeconds: SESSION_SECONDS,
    });

    // What `aws_signing_helper` on the box is started with (task 0687 step 3).
    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'TrustAnchorArn', {
      value: anchor.attrTrustAnchorArn,
    });
    new cdk.CfnOutput(this, 'ProfileArn', { value: profile.attrProfileArn });
    new cdk.CfnOutput(this, 'RoleArn', { value: role.attrArn });
  }
}
