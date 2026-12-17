import type {
  ContractDetailResponse,
  SourceVerificationResponse,
  VerificationStatus,
} from '@rumblefish/api-types';
import { act, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../test-utils.js';

import ContractDetailPage from '../ContractDetailPage.js';

// Real hooks and a real query cache, only `fetch` is fake: what the page shows
// while a lookup repeats depends on what the cache kept from the one before.

const CONTRACT = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75';
const OLD_HASH = 'aa'.repeat(32);
const NEW_HASH = 'bb'.repeat(32);

// The other tabs have their own queries; only Verified Code is real here.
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

function verification(status: VerificationStatus, wasmHash: string): Response {
  const body: SourceVerificationResponse = {
    contract_id: CONTRACT,
    wasm_hash: wasmHash,
    status,
    checked_at: '2026-10-14T13:30:48.961Z',
    verifiers: [
      { name: 'Verifier', url: 'https://results.example', status: 'verified' },
    ],
    source: null,
    build: null,
  };
  return json(body);
}

function lookupFailed(): Response {
  return json({ code: 'source_verification_failed', message: 'boom' }, 500);
}

/** Answers both endpoints from now on; a second call replaces the answers. */
function stubApi(
  wasmHash: string,
  verificationReply: () => Response | Promise<Response>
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
  };
  const verificationLookup = vi.fn(verificationReply);
  vi.stubGlobal('fetch', async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === `/v1/contracts/${CONTRACT}`) return json(detail);
    if (path === `/v1/contracts/${CONTRACT}/verification`) {
      return verificationLookup();
    }
    throw new Error(`unexpected request: ${path}`);
  });
  return verificationLookup;
}

function renderPage(search = '') {
  return renderWithProviders(<ContractDetailPage />, {
    initialEntries: [`/contracts/${CONTRACT}${search}`],
    routePath: '/contracts/:contractId',
  });
}

/** The reader comes back to the window after the answers went stale. */
function returnToWindowLater(): void {
  vi.setSystemTime(Date.now() + 60 * 60_000);
  act(() => {
    window.dispatchEvent(new Event('visibilitychange'));
  });
}

const chip = () => screen.queryByText('Verified source');
const dot = () => screen.queryByTestId('verified-dot');
const verifiedTab = () =>
  within(
    screen.getByRole('tablist', { name: 'Contract sections' })
  ).queryByRole('tab', { name: /Verified Code/ });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a verification counts only for the WASM the contract runs now', () => {
  it('shows chip, dot and tab when both answers name the same hash', async () => {
    stubApi(NEW_HASH, () => verification('verified', NEW_HASH));
    renderPage();

    expect(await screen.findByText('Verified source')).toBeInTheDocument();
    expect(dot()).toBeInTheDocument();
    expect(verifiedTab()).toBeInTheDocument();
  });

  it('shows no chip, dot or tab when the verification is for another hash', async () => {
    const lookup = stubApi(NEW_HASH, () => verification('verified', OLD_HASH));
    const { queryClient } = renderPage();
    await waitFor(() => {
      expect(lookup).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });

    expect(chip()).toBeNull();
    expect(dot()).toBeNull();
    expect(verifiedTab()).toBeNull();
  });

  it('drops the chip and offers Try again when the lookup fails after an upgrade', async () => {
    stubApi(OLD_HASH, () => verification('verified', OLD_HASH));
    renderPage();
    await screen.findByText('Verified source');

    const lookup = stubApi(NEW_HASH, lookupFailed);
    returnToWindowLater();
    await waitFor(() => expect(lookup).toHaveBeenCalled());

    await waitFor(() => expect(chip()).toBeNull());
    await waitFor(() => expect(verifiedTab()).toBeInTheDocument());
    await userEvent.click(screen.getByText('Verified Code'));
    expect(
      await screen.findByRole('button', { name: 'Try again' })
    ).toBeInTheDocument();
    expect(chip()).toBeNull();
    expect(dot()).toBeNull();
  });

  it('keeps the reader on Verified Code while the new code is looked up', async () => {
    stubApi(OLD_HASH, () => verification('verified', OLD_HASH));
    renderPage('?tab=verified');
    await screen.findByText('Verified source');

    let answer: (response: Response) => void = () => undefined;
    stubApi(
      NEW_HASH,
      () => new Promise<Response>((resolve) => (answer = resolve))
    );
    returnToWindowLater();
    await waitFor(() => expect(chip()).toBeNull());

    expect(verifiedTab()).toHaveAttribute('aria-selected', 'true');
    expect(dot()).toBeNull();

    answer(verification('verified', NEW_HASH));
    expect(await screen.findByText('Verified source')).toBeInTheDocument();
    expect(verifiedTab()).toHaveAttribute('aria-selected', 'true');
  });
});

describe('a contract without a verified source', () => {
  it('shows no tab while the new code is looked up after an upgrade', async () => {
    const first = stubApi(OLD_HASH, () => verification('none', OLD_HASH));
    const { queryClient } = renderPage();
    await waitFor(() => {
      expect(first).toHaveBeenCalled();
      expect(queryClient.isFetching()).toBe(0);
    });

    const second = stubApi(NEW_HASH, () => new Promise(() => undefined));
    returnToWindowLater();
    await waitFor(() => expect(second).toHaveBeenCalled());
    await waitFor(() =>
      expect(document.body).toHaveTextContent(NEW_HASH.slice(0, 4))
    );

    expect(verifiedTab()).toBeNull();
  });
});

describe('the Verified Code tab while a failed lookup repeats', () => {
  /** Fails the first lookup, then holds the repeated one open. */
  async function repeatAfterFailure(search = '') {
    stubApi(OLD_HASH, lookupFailed);
    renderPage(search);
    await waitFor(() => expect(verifiedTab()).toBeInTheDocument());
    if (search) await screen.findByRole('button', { name: 'Try again' });

    let answer: (response: Response) => void = () => undefined;
    const lookup = stubApi(
      OLD_HASH,
      () => new Promise<Response>((resolve) => (answer = resolve))
    );
    returnToWindowLater();
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    return { answer: (response: Response) => answer(response) };
  }

  it.each([
    ['Interface', ''],
    ['Verified Code', '?tab=verified'],
  ])('stays, without a dot, for a reader on %s', async (openTab, search) => {
    await repeatAfterFailure(search);

    expect(verifiedTab()).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: openTab })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(dot()).toBeNull();
    expect(chip()).toBeNull();
  });

  it('gets its dot, and the header its chip, when the repeat answers verified', async () => {
    const { answer } = await repeatAfterFailure();
    answer(verification('verified', OLD_HASH));

    expect(await screen.findByText('Verified source')).toBeInTheDocument();
    expect(dot()).toBeInTheDocument();
    expect(verifiedTab()).toBeInTheDocument();
  });

  it('goes away when the repeat answers none', async () => {
    const { answer } = await repeatAfterFailure();
    expect(verifiedTab()).toBeInTheDocument();
    answer(verification('none', OLD_HASH));

    await waitFor(() => expect(verifiedTab()).toBeNull());
  });

  it('is not there during the very first lookup', async () => {
    const lookup = stubApi(OLD_HASH, () => new Promise(() => undefined));
    renderPage();
    await waitFor(() => expect(lookup).toHaveBeenCalled());

    expect(verifiedTab()).toBeNull();
  });
});
