import type {
  ContractDetailResponse,
  SourceVerificationResponse,
  VerificationStatus,
} from '@rumblefish/api-types';
import { screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../test-utils.js';

import ContractDetailPage from '../ContractDetailPage.js';

const CONTRACT = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const HASH = 'aa'.repeat(32);
const LINK_TEXT = 'Verify source code';
const DESCRIPTION =
  'Is this your contract? Submit its source code for verification at BlockSmith.';

// The tab bodies have their own queries; only the header is tested here.
vi.mock('../contracts/ContractInterface.js', () => ({
  ContractInterface: () => null,
}));
vi.mock('../contracts/ContractCode.js', () => ({ ContractCode: () => null }));
vi.mock('../contracts/ContractInvocations.js', () => ({
  ContractInvocations: () => null,
}));
vi.mock('../contracts/ContractEvents.js', () => ({
  ContractEvents: () => null,
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function verification(status: VerificationStatus, wasmHash = HASH): Response {
  const body: SourceVerificationResponse = {
    contract_id: CONTRACT,
    wasm_hash: wasmHash,
    status,
    checked_at: '2026-10-14T13:30:48.961Z',
    verifiers: [],
    source: null,
    build: null,
  };
  return json(body);
}

function renderPage(
  wasmHash: string | null,
  verificationReply: () => Response | Promise<Response>,
  extra: Partial<ContractDetailResponse> = {}
) {
  const detail: ContractDetailResponse = {
    contract_id: CONTRACT,
    contract_type: 1,
    contract_type_name: 'other',
    is_sac: false,
    sac_asset: null,
    deployer: null,
    deployed_at_ledger: 50_463_389,
    wasm_hash: wasmHash,
    stats: {
      recent_events: 0,
      recent_invocations: 0,
      recent_unique_callers: 0,
      stats_window: '7 days',
    },
    ...extra,
  };
  const lookup = vi.fn(verificationReply);
  vi.stubGlobal('fetch', async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === `/v1/contracts/${CONTRACT}`) return json(detail);
    if (path === `/v1/contracts/${CONTRACT}/verification`) return lookup();
    throw new Error(`unexpected request: ${path}`);
  });
  const { queryClient } = renderWithProviders(<ContractDetailPage />, {
    initialEntries: [`/contracts/${CONTRACT}`],
    routePath: '/contracts/:contractId',
  });
  return { lookup, queryClient };
}

const findTabs = () =>
  screen.findByRole('tablist', { name: 'Contract sections' });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the "Verify source code" link', () => {
  it('opens the BlockSmith form in a new tab when nobody verified the code', async () => {
    renderPage(HASH, () => verification('none'));

    const link = await screen.findByRole('link', { name: LINK_TEXT });
    expect(link).toHaveAttribute('href', 'https://sv.blocksmith.co/verify');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')?.split(' ')).toContain('noopener');
    expect(screen.queryByRole('button', { name: LINK_TEXT })).toBeNull();
  });

  it('says in its tooltip who it is for', async () => {
    renderPage(HASH, () => verification('none'));

    const link = await screen.findByRole('link', { name: LINK_TEXT });
    await userEvent.hover(link);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(DESCRIPTION);
    expect(link).toHaveAccessibleDescription(DESCRIPTION);
  });

  it('is there when another contract sets the code', async () => {
    renderPage(HASH, () => verification('none'), {
      executable_owner: CONTRACT,
      executable_tag: 'amm.vault',
    });

    await screen.findByText('Externally managed');
    expect(
      await screen.findByRole('link', { name: LINK_TEXT })
    ).toBeInTheDocument();
  });

  it('stays on every tab', async () => {
    renderPage(HASH, () => verification('none'));
    await screen.findByRole('link', { name: LINK_TEXT });

    const tabs = within(await findTabs()).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toContain('Decompilation');
    for (const tab of tabs) {
      await userEvent.click(tab);
      expect(tab).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('link', { name: LINK_TEXT })).toBeInTheDocument();
    }
  });

  it.each<VerificationStatus>([
    'verified',
    'verified_private',
    'mismatched',
    'disputed',
    'unverified',
    'unavailable',
  ])('is absent for %s', async (status) => {
    const { lookup, queryClient } = renderPage(HASH, () =>
      verification(status)
    );
    await findTabs();
    await waitFor(() => {
      expect(lookup).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByText(LINK_TEXT)).toBeNull();
  });

  it('is absent for a contract without its own code', async () => {
    const { queryClient } = renderPage(null, () => verification('none'));
    await findTabs();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(screen.queryByText(LINK_TEXT)).toBeNull();
  });

  it('is absent when the answer is about the code before an upgrade', async () => {
    const { lookup, queryClient } = renderPage(HASH, () =>
      verification('none', 'bb'.repeat(32))
    );
    await findTabs();
    await waitFor(() => {
      expect(lookup).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByText(LINK_TEXT)).toBeNull();
  });

  it('is absent while the lookup is pending', async () => {
    const { lookup } = renderPage(HASH, () => new Promise(() => undefined));
    await findTabs();
    await waitFor(() => expect(lookup).toHaveBeenCalled());

    expect(screen.queryByText(LINK_TEXT)).toBeNull();
  });

  it.each([404, 500])('is absent when the lookup fails (%i)', async (code) => {
    const { lookup, queryClient } = renderPage(HASH, () =>
      json({ code: 'lookup_failed', message: 'boom' }, code)
    );
    await findTabs();
    await waitFor(() => {
      expect(lookup).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(screen.queryByText(LINK_TEXT)).toBeNull();
  });
});
