import type { ChartDataPoint } from '@rumblefish/api-types';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../test-utils.js';
import { PoolCharts, toChartPoints } from '../PoolCharts.js';

const hookMock = vi.hoisted(() => ({ usePoolChart: vi.fn() }));

vi.mock('../../../api/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/index.js')>()),
  usePoolChart: hookMock.usePoolChart,
}));

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const row = (bucket: string, tvl: string | null): ChartDataPoint => ({
  bucket,
  tvl,
  samples_in_bucket: 1,
});

describe('toChartPoints', () => {
  it('stamps a state metric at the bucket END, not its start', () => {
    // Weekly bucket Mon Aug 3 whose argMax TVL was measured near Aug 9 —
    // the point belongs at the week's end, else stepAfter draws the next
    // week's drop from Monday (the 1Y "cliff a week early" bug).
    const pts = toChartPoints(
      [row('2026-08-03T00:00:00Z', '40492.13')],
      'tvl',
      WEEK_MS,
      Date.parse('2026-08-18T12:00:00Z')
    );
    expect(pts).toEqual([
      { timestamp: Date.parse('2026-08-10T00:00:00Z'), value: 40492.13 },
    ]);
  });

  it('clamps the in-progress bucket to now', () => {
    const now = Date.parse('2026-08-18T09:42:40Z');
    const pts = toChartPoints(
      [row('2026-08-17T00:00:00Z', '9934.41')],
      'tvl',
      WEEK_MS,
      now
    );
    expect(pts[0]?.timestamp).toBe(now);
  });

  it('keeps flows (shift 0) on the bucket start', () => {
    const pts = toChartPoints(
      [
        {
          bucket: '2026-08-10T00:00:00Z',
          volume: '12.5',
          samples_in_bucket: 3,
        },
      ],
      'volume',
      0,
      Date.parse('2026-08-18T12:00:00Z')
    );
    expect(pts).toEqual([
      { timestamp: Date.parse('2026-08-10T00:00:00Z'), value: 12.5 },
    ]);
  });

  it('drops null-metric rows instead of zeroing them', () => {
    const pts = toChartPoints(
      [row('2026-08-03T00:00:00Z', null), row('2026-08-10T00:00:00Z', '5')],
      'tvl',
      WEEK_MS,
      Date.parse('2026-08-18T12:00:00Z')
    );
    expect(pts).toHaveLength(1);
    expect(pts[0]?.value).toBe(5);
  });
});

describe('PoolCharts', () => {
  const chart = {
    data: {
      interval: '1d',
      data_points: [
        {
          bucket: '2026-09-28T00:00:00Z',
          tvl: '8026654.16',
          samples_in_bucket: 3,
        },
      ],
    },
    isLoading: false,
    isPlaceholderData: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };

  /** A soroban pool's volume is read from its trades now, so its tabs
   *  behave like a classic pool's: no "not indexed" state is left. */
  it('gives a soroban pool the same volume states as a classic one', () => {
    hookMock.usePoolChart.mockReturnValue(chart);
    renderWithProviders(<PoolCharts poolId="CDMH" />);

    fireEvent.click(screen.getByRole('tab', { name: 'Volume' }));

    expect(screen.queryByText('Not indexed yet')).toBeNull();
    expect(screen.getByText('No activity in this period')).toBeInTheDocument();
  });

  // The day a point is stamped at, in the reader's own time zone.
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });

  it('stamps a daily TVL point at the end of its day', () => {
    hookMock.usePoolChart.mockReturnValue(chart);
    renderWithProviders(<PoolCharts poolId="LABC" />);

    expect(
      screen.getByText(`${day('2026-09-29T00:00:00Z')} · TVL`)
    ).toBeInTheDocument();
  });

  // Until 1Y loads, the chart holds 1D's hourly points: they stay at their
  // hour, not a day later, and the chart is dimmed.
  it('keeps the last range where it was while a new one loads', () => {
    const hourly = {
      ...chart,
      data: { ...chart.data, interval: '1h' },
    };
    hookMock.usePoolChart.mockReturnValue(hourly);
    const { container } = renderWithProviders(<PoolCharts poolId="LABC" />);
    const caption = `${day('2026-09-28T01:00:00Z')} · TVL`;
    expect(screen.getByText(caption)).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();

    hookMock.usePoolChart.mockReturnValue({
      ...hourly,
      data: { ...hourly.data },
      isPlaceholderData: true,
    });
    fireEvent.click(screen.getByRole('button', { name: '1Y' }));

    expect(screen.getByText(caption)).toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).toHaveStyle({
      opacity: '0.4',
    });
  });

  it('keeps the no-activity state where volume is indexed', () => {
    hookMock.usePoolChart.mockReturnValue(chart);
    renderWithProviders(<PoolCharts poolId="LABC" />);

    fireEvent.click(screen.getByRole('tab', { name: 'Volume' }));

    expect(screen.getByText('No activity in this period')).toBeInTheDocument();
  });
});
