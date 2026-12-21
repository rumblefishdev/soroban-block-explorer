import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as rolesanywhere from 'aws-cdk-lib/aws-rolesanywhere';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

import type { EnvironmentConfig } from '../types.js';
import { enrichmentQueueName } from '../enrichment-queue.js';

const here = dirname(fileURLToPath(import.meta.url));
// The CA that signs the box's mTLS client certificates, as IndexerBox's.
const CA_CERT = resolve(here, '../../../../infra-hetzner/ca/ca.crt');

const SESSION_SECONDS = 12 * 3600;

export interface EnrichmentBoxStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/**
 * The enrichment worker's `serve` on ch-prod-01 (task 0695): the role it
 * takes messages off the enrichment queue with, through IAM Roles Anywhere.
 * Its own anchor and CN, as IndexerBox has: the CN is what keeps one service
 * from taking another's role, and the indexer's role fills the queue this one
 * empties. Never delete this stack while the worker runs on the box.
 */
export class EnrichmentBoxStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: EnrichmentBoxStackProps) {
    super(scope, id, props);
    const { config } = props;
    const box = config.enrichmentBox;
    if (!box) throw new Error('EnrichmentBoxStack needs config.enrichmentBox');
    const name = `${config.envName}-enrichment-box`;

    const anchor = new rolesanywhere.CfnTrustAnchor(this, 'TrustAnchor', {
      name,
      enabled: true,
      source: {
        sourceType: 'CERTIFICATE_BUNDLE',
        sourceData: { x509CertificateData: readFileSync(CA_CERT, 'utf8') },
      },
    });

    // As in IndexerBox: the IP stays out of this public repo, and after the
    // parameter changes this stack must be redeployed.
    const boxIp = ssm.StringParameter.valueForStringParameter(
      this,
      box.boxIpParameter
    );

    // By name, not a Compute prop: a cross-stack reference would export it.
    const enrichmentQueueArn = this.formatArn({
      service: 'sqs',
      resource: enrichmentQueueName(config),
    });

    const role = new iam.CfnRole(this, 'Role', {
      roleName: name,
      description:
        "The enrichment worker's serve on ch-prod-01 through IAM Roles Anywhere: takes messages off the enrichment queue, from the box's IP only (task 0695).",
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
          policyName: 'work-the-enrichment-queue',
          policyDocument: new iam.PolicyDocument({
            statements: [
              // The two calls `serve` makes. A message it does not delete
              // comes back after the queue's visibility timeout, so it never
              // changes visibility, and the queue URL is configured, not
              // looked up.
              new iam.PolicyStatement({
                actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'],
                resources: [enrichmentQueueArn],
                conditions: {
                  IpAddress: {
                    'aws:SourceIp': cdk.Fn.join('', [boxIp, '/32']),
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
