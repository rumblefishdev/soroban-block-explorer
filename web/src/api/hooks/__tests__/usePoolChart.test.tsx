import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { intervalMs, usePoolChart, type ChartPeriod } from '../usePoolChart.js';

import type { ReactNode } from 'react';

const asked = vi.hoisted(() => vi.fn());
vi.mock('@rumblefish/api-types', () => ({
  getPoolChartOptions: ({ query }: { query: unknown }) => {
    asked(query);
    return { queryKey: ['chart'], queryFn: () => new Promise(() => undefined) };
  },
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-12-28T12:34:56Z');
});
afterEach(() => {
  vi.useRealTimers();
});

// A week holds seven days in one point, so a last day with no price hid the
// days before it that had one. A day per point needs no such choice.
it('asks for a year of daily points', () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  renderHook(() => usePoolChart('POOL', '1Y'), { wrapper });

  expect(asked).toHaveBeenLastCalledWith({
    interval: '1d',
    from: '2025-12-28T00:00:00.000Z',
  });
  expect(intervalMs('1d')).toBe(24 * 60 * 60 * 1000);
});

// The caches answer only a question asked before, word for word.
it('asks the same question when a range is picked again within the hour', () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const first = { interval: '1h', from: '2026-12-27T12:00:00.000Z' };
  const { rerender } = renderHook(
    ({ period }: { period: ChartPeriod }) => usePoolChart('POOL', period),
    { wrapper, initialProps: { period: '1D' } }
  );
  expect(asked).toHaveBeenLastCalledWith(first);

  rerender({ period: '1Y' });
  vi.setSystemTime('2026-12-28T12:59:59Z');
  rerender({ period: '1D' });
  expect(asked).toHaveBeenLastCalledWith(first);
});
