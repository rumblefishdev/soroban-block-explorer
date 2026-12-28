import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { intervalMs, usePoolChart, type ChartPeriod } from '../usePoolChart.js';

import type { ReactNode } from 'react';

const request = vi.hoisted(() => vi.fn());
vi.mock('@rumblefish/api-types', () => ({
  getPoolChartOptions: ({ query }: { query: unknown }) => ({
    queryKey: ['chart', query],
    queryFn: () => request(query),
  }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-12-28T12:34:56Z');
  request.mockReset();
  // An answer that names its question.
  request.mockImplementation((query: unknown) => Promise.resolve(query));
});
afterEach(() => {
  vi.useRealTimers();
});

function renderChart(period: ChartPeriod) {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    (props: { period: ChartPeriod }) => usePoolChart('POOL', props.period),
    { wrapper, initialProps: { period } }
  );
}

const answer = () => act(() => vi.advanceTimersByTimeAsync(1));

// A week holds seven days in one point, so a last day with no price hid the
// days before it that had one. A day per point needs no such choice.
it.each([
  ['1D', '1h', '2026-12-27T12:00:00.000Z'],
  ['7D', '1h', '2026-12-21T12:00:00.000Z'],
  ['30D', '1d', '2026-11-28T00:00:00.000Z'],
  ['1Y', '1d', '2025-12-28T00:00:00.000Z'],
] as const)('asks for %s in %s points from %s', (period, interval, from) => {
  renderChart(period);
  expect(request).toHaveBeenLastCalledWith({ interval, from });
});

it('knows how wide a point is', () => {
  expect(intervalMs('1h')).toBe(60 * 60 * 1000);
  expect(intervalMs('1d')).toBe(24 * 60 * 60 * 1000);
});

it('keeps the last range while a new one loads, and asks for each once', async () => {
  const { result, rerender } = renderChart('1D');
  await answer();
  const day = result.current.data;
  expect(day).toMatchObject({ interval: '1h' });

  rerender({ period: '1Y' });
  expect(result.current.data).toEqual(day);
  expect(result.current.isPlaceholderData).toBe(true);
  await answer();
  expect(result.current.data).toMatchObject({ interval: '1d' });
  expect(result.current.isPlaceholderData).toBe(false);

  await act(() => vi.advanceTimersByTimeAsync(4 * 60 * 1000));
  rerender({ period: '1D' });
  await answer();
  expect(result.current.data).toEqual(day);
  expect(request).toHaveBeenCalledTimes(2);
});
