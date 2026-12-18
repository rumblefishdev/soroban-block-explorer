import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

import type { EnvironmentConfig } from '../types.js';

export interface EnrichmentAlarmsProps {
  readonly config: EnvironmentConfig;
  readonly enrichmentDlq: sqs.IQueue;
  readonly enrichmentWorkerFunction: lambda.IFunction;
  /** Attaches the stack's alarm and OK actions (Slack). */
  readonly withActions: (alarm: cloudwatch.Alarm) => cloudwatch.Alarm;
}

/**
 * Alarms on the type-1 enrichment worker: messages it gave up on (5b) and
 * Lambda errors (5c). Part of `CloudWatchStack`; created in its scope, so the
 * alarms keep their construct ids.
 */
export function addEnrichmentAlarms(
  scope: Construct,
  {
    config,
    enrichmentDlq,
    enrichmentWorkerFunction,
    withActions,
  }: EnrichmentAlarmsProps
): void {
  // ---------------------
  // Alarm 5b: Type-1 enrichment DLQ depth (task 0191)
  //
  // Same zero-tolerance level shape as Alarm 3. What lands here: DB-write
  // failures during a CH incident (redrive material) and worker
  // crash/timeout poison pills (reproduction evidence). Dead issuer
  // domains — historically 100% of this queue's traffic (measured 30
  // days: 6 keys, ~1000 retries, zero genuine blips) — no longer arrive:
  // connect-level fetch failures classify permanent and sentinel
  // immediately (enrichment-shared http_transient.rs, 2026-08-11).
  // Re-arm answer: fix the cause, then REDRIVE per docs/runbooks/dlq.md.
  // ---------------------
  withActions(
    new cloudwatch.Alarm(scope, 'EnrichmentDlqDepthAlarm', {
      alarmName: `${config.envName}-enrichment-dlq-depth`,
      alarmDescription:
        'Enrichment worker DLQ has messages - a DB incident or a poison-pill message (dead-domain fetches sentinel instead of landing here). Runbook: docs/runbooks/dlq.md (inspect, fix cause, then redrive).',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/SQS',
        metricName: 'ApproximateNumberOfMessagesVisible',
        dimensionsMap: { QueueName: enrichmentDlq.queueName },
        period: cdk.Duration.minutes(1),
        statistic: cloudwatch.Stats.MAXIMUM,
        label: 'Enrichment DLQ depth',
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      // NOT_BREACHING — same idle-empty rationale as Alarm 3.
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
  );

  // ---------------------
  // Alarm 5c: Type-1 enrichment worker errors (tasks 0191, 0672)
  // Any Lambda `Errors` in 5 minutes. Not a ratio: the worker runs at most
  // ~155 invocations per 5 minutes (30 days to 2026-11-13), so one error was
  // already over the old 1% in nearly every window. Kept as a page: on
  // 2026-10-15 it was the only one while the DLQ alarm sat latched (0671).
  // Rule 2 (ADR 0054): an error count per window is an event, not a
  // standing level.
  // ---------------------
  withActions(
    new cloudwatch.Alarm(scope, 'EnrichmentWorkerErrorRateAlarm', {
      alarmName: `${config.envName}-enrichment-worker-error-rate`,
      alarmDescription:
        'The enrichment worker Lambda failed at least once in 5 minutes - DB / network / SEP-1 issues. Its DLQ alarm may be latched; read the worker log.',
      metric: enrichmentWorkerFunction.metricErrors({
        period: cdk.Duration.minutes(5),
        statistic: cloudwatch.Stats.SUM,
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      // NOT_BREACHING is correct here (task 0455 review): no datapoint
      // means 0 invocations, and for this worker that is a NORMAL
      // state — it only runs when the producer publishes misses.
      // BREACHING would page continuously.
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
  );
}
