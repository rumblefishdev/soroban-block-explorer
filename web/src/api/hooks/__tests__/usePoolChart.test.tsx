import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { periodBucketMs, usePoolChart } from '../usePoolChart.js';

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
  vi.setSystemTime('2026-12-28T12:00:00Z');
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
    from: '2025-12-28T12:00:00.000Z',
  });
  expect(periodBucketMs('1Y')).toBe(24 * 60 * 60 * 1000);
});
