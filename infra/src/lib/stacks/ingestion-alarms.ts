import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import type * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

import type { EnvironmentConfig } from '../types.js';
import { addGalexieProtocolWatch } from './galexie-protocol-watch.js';

export interface IngestionAlarmsProps {
  readonly config: EnvironmentConfig;
  readonly ingestQueue: sqs.IQueue;
  readonly galexieCluster?: ecs.ICluster;
  readonly galexieService?: ecs.IBaseService;
  /** The indexer, whose `STELLAR_XDR_MAJOR` the protocol watch reads. */
  readonly indexerFunction: lambda.IFunction;
  /** Attaches the stack's alarm and OK actions (Slack). */
  readonly withActions: (alarm: cloudwatch.Alarm) => cloudwatch.Alarm;
}

/**
 * Alarms on getting ledgers in: is the newest indexed ledger young, whatever
 * the source (1c, every environment); with our own Galexie, is its disk filling
 * (1b) and is a protocol upgrade coming that we are not ready for (1d); with
 * the public data lake, are the indexer's wake-ups multiplying (1e).
 * Part of `CloudWatchStack`; created in its scope, so the alarms keep their
 * construct ids.
 */
export function addIngestionAlarms(
  scope: Construct,
  {
    config,
    ingestQueue,
    galexieCluster,
    galexieService,
    indexerFunction,
    withActions,
  }: IngestionAlarmsProps
): void {
  // ---------------------
  // Alarm 1c: ingestion stall (tasks 0553, 0674)
  // The one ingestion alarm, in every environment: the newest indexed ledger
  // is over 60 s old for 3 minutes, or none was indexed. It covers Galexie
  // or the lake stopping, the indexer paused, crashing or failing every
  // ledger, a ledger missing on S3 (that case returns Ok and acks the
  // doorbell, `handler/mod.rs`) and a protocol upgrade the parser cannot
  // decode. Replayed on production's 1-minute `IngestionLagSeconds` from
  // 10-29 to 11-13 it gave 2 incidents where the old producer and consumer
  // alarms paged 9 times, and paged 5 minutes earlier (lore-0674 notes);
  // the healthy daily max was 7-30 s in production and near 10 s on testnet.
  //
  // ADR 0054: rule 2, lag over 60 s is never an accepted standing state and
  // the alarm re-arms when ingestion resumes. Rule 3, it is the only
  // BREACHING ingestion witness: a stalled indexer publishes no datapoint.
  // Rule 4, a planned pause pages once, and a forgotten re-enable stays in
  // ALARM.
  //
  // The construct id keeps its testnet-only name: renaming it would replace
  // `testnet-ingestion-stall`, which CloudFormation refuses for a resource
  // with a fixed name.
  // ---------------------
  withActions(
    new cloudwatch.Alarm(scope, 'LakeStallAlarm', {
      alarmName: `${config.envName}-ingestion-stall`,
      alarmDescription:
        'The newest indexed ledger is over 60 s old for 3 minutes, or none was indexed. Galexie or the lake stopped, the indexer is paused or failing, or a protocol upgrade it cannot decode. Runbook: docs/runbooks/health.md.',
      metric: new cloudwatch.Metric({
        namespace: 'SorobanBlockExplorer/Indexer',
        metricName: 'IngestionLagSeconds',
        dimensionsMap: { Environment: config.envName },
        period: cdk.Duration.minutes(1),
        statistic: cloudwatch.Stats.MAXIMUM,
      }),
      threshold: 60,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    })
  );

  if (galexieCluster && galexieService) {
    // Alarm 1d: is a Galexie with a newer captive core out, ours not on it,
    // or a soroban-env-host on a stellar-xdr our indexer lacks?
    addGalexieProtocolWatch(scope, {
      config,
      galexieCluster,
      galexieService,
      indexerFunction,
      withActions,
    });

    // ---------------------
    // Alarm 1b: Galexie ephemeral storage utilization (%)
    // captive-core's BucketList (current ledger state) + catchup temp live on
    // the task's ephemeral disk. Baseline ~30%; >60% sustained = plan a disk
    // bump BEFORE a merge/catchup spike hits the "No space left on device"
    // ceiling (the 2026-07-01/02 deadlock: full disk → catchup never completes
    // → temp never cleaned → task wedged while `pgrep stellar-core` still
    // reports healthy). Metric-math on % is robust to disk-size changes.
    // Sustained 3×5 min avoids paging on a transient merge spike.
    // Re-arm answer (rule 2, ADR 0054): a level alarm is correct here — the
    // condition is "act before the ceiling", and acting (disk bump / temp
    // cleanup, see the 0367 runbook trail) drops utilization below 60%,
    // which clears and re-arms the alarm. Standing >60% is never accepted.
    // ---------------------
    const ephemeralUsed = new cloudwatch.Metric({
      namespace: 'ECS/ContainerInsights',
      metricName: 'EphemeralStorageUtilized',
      dimensionsMap: {
        ClusterName: galexieCluster.clusterName,
        ServiceName: galexieService.serviceName,
      },
      period: cdk.Duration.minutes(5),
      statistic: cloudwatch.Stats.MAXIMUM,
    });
    const ephemeralReserved = new cloudwatch.Metric({
      namespace: 'ECS/ContainerInsights',
      metricName: 'EphemeralStorageReserved',
      dimensionsMap: {
        ClusterName: galexieCluster.clusterName,
        ServiceName: galexieService.serviceName,
      },
      period: cdk.Duration.minutes(5),
      statistic: cloudwatch.Stats.MAXIMUM,
    });
    withActions(
      new cloudwatch.Alarm(scope, 'GalexieEphemeralStorageAlarm', {
        alarmName: `${config.envName}-galexie-ephemeral-storage`,
        alarmDescription:
          'Galexie captive-core ephemeral disk >60% - approaching the deadlock ceiling; plan a disk bump.',
        metric: new cloudwatch.MathExpression({
          expression: '(used / reserved) * 100',
          usingMetrics: { used: ephemeralUsed, reserved: ephemeralReserved },
          period: cdk.Duration.minutes(5),
          label: 'Ephemeral Used (%)',
        }),
        threshold: config.galexieEphemeralUtilizationThreshold,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        // NOT_BREACHING is correct here (task 0455 review): Container
        // Insights stops publishing when no task is running, so missing
        // data means "service stopped", not "disk full" — and a stopped
        // Galexie already pages via the stall alarm's BREACHING above.
        // Paging here too would double-page one incident.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );
  } else {
    // ---------------------
    // Alarm 1e: runaway wake-ups (task 0553)
    // The indexer reading the lake wakes itself, and AWS's loop guard is off
    // for it (compute-stack.ts), so this alarm takes the guard's place. It
    // counts wake-up messages SENT to the ingest queue: one chain plus the
    // keepalive is ~13 a minute, ~195 per 15 min, and 400 means chains are
    // breeding. Not invocations: after a long catch-up the keepalives that
    // piled up are consumed in a burst (629 invocations in 15 min on
    // 2026-10-06) while sends stay at 10-14 a minute. Reserved concurrency 1
    // caps the cost meanwhile. NOT_BREACHING: no wake-ups at all is the stall
    // alarm's job.
    // ---------------------
    withActions(
      new cloudwatch.Alarm(scope, 'IndexerRunawayAlarm', {
        alarmName: `${config.envName}-indexer-runaway-wakeups`,
        alarmDescription:
          'Over 400 wake-up messages were sent to the indexer queue in 15 minutes twice in a row - its self-paced wake-ups are multiplying. Check the indexer logs for several chains.',
        metric: new cloudwatch.Metric({
          namespace: 'AWS/SQS',
          metricName: 'NumberOfMessagesSent',
          dimensionsMap: { QueueName: ingestQueue.queueName },
          period: cdk.Duration.minutes(15),
          statistic: cloudwatch.Stats.SUM,
        }),
        threshold: 400,
        comparisonOperator:
          cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 2,
        datapointsToAlarm: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      })
    );
  }
}
