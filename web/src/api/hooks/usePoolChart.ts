import { getPoolChartOptions } from '@rumblefish/api-types';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { detailPolicy } from '../polling.js';

/**
 * Chart period presets per Figma (node `325:24354`). The values are the
 * keys produced by the `TimeSeriesChart` interval selector (task 0065).
 */
export type ChartPeriod = '1D' | '7D' | '30D' | '1Y';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Per-preset backend params. */
const PERIOD_CONFIG: Record<
  ChartPeriod,
  { interval: '1h' | '1d'; spanMs: number }
> = {
  '1D': { interval: '1h', spanMs: DAY_MS },
  '7D': { interval: '1h', spanMs: 7 * DAY_MS },
  '30D': { interval: '1d', spanMs: 30 * DAY_MS },
  '1Y': { interval: '1d', spanMs: 365 * DAY_MS },
};

/**
 * Width in ms of the buckets of an interval — the one the answer names, not
 * the picked period's: until the new range loads, the chart shows the last
 * range's points.
 */
export function intervalMs(interval: string): number {
  switch (interval) {
    case '1h':
      return HOUR_MS;
    case '1d':
      return DAY_MS;
    default:
      throw new Error(`the page asks for no ${interval} chart`);
  }
}

/**
 * Maps a period preset to the underlying backend `(interval, from)`
 * params. `to` is omitted — the backend defaults it to `now()`.
 *
 * `from` starts at a whole bucket (UTC, as the backend cuts them), so going
 * back to a range asks the same question, and the query cache answers it for
 * as long as it keeps the range (5 minutes).
 */
function periodToQueryParams(period: ChartPeriod): {
  interval: '1h' | '1d';
  from: string;
} {
  const { interval, spanMs } = PERIOD_CONFIG[period];
  const start = Date.now() - spanMs;
  return {
    interval,
    from: new Date(start - (start % intervalMs(interval))).toISOString(),
  };
}

/**
 * Fetches the time-series chart for a single liquidity pool
 * (`GET /liquidity-pools/:id/chart`). The `period` arg selects one of the
 * four Figma presets (1D / 7D / 30D / 1Y) and is translated to the
 * backend's `(interval, from)` params.
 *
 * Disabled until both a pool id and a period are present.
 */
export const usePoolChart = (poolId: string, period: ChartPeriod) => {
  // `from` is anchored at the first render that produced this period —
  // the memo only re-runs when `period` changes, so a long-lived session
  // on the same preset shows data starting at "X ago from the time the
  // page loaded" (at the whole hour or day before it), not literal "X ago
  // from now". Acceptable for an
  // explorer (5-min stale-time triggers a refetch which recomputes
  // `from` on memo re-evaluation after remount); a trading UI would
  // want a periodic re-anchor.
  const query = useMemo(() => periodToQueryParams(period), [period]);
  return useQuery({
    ...getPoolChartOptions({
      path: { pool_id: poolId },
      query,
    }),
    ...detailPolicy,
    enabled: poolId.length > 0,
  });
};
