import {
  QueryClient,
  focusManager,
  onlineManager,
} from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../test-utils.js';
import {
  ARCHIVE_NOT_VERIFIED,
  ARCHIVE_UNREADABLE,
  SourceArchiveError,
  type DownloadProgress,
  type SourceFile,
  type readSourceArchive,
} from '../sourceArchive.js';
import {
  VerifiedCode,
  isShownVerification,
  verifiedByNames,
  type ShownVerification,
} from '../VerifiedCode.js';

import type { VerificationStatus } from '@rumblefish/api-types';

// jsdom has no Blob.stream(), which the real reader unpacks with.
const archive = vi.hoisted(() => ({
  readSourceArchive: vi.fn<typeof readSourceArchive>(),
}));
vi.mock('../sourceArchive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sourceArchive.js')>()),
  ...archive,
}));

// A real testnet contract and its verified hash (BlockSmith staging, 2026-10-14).
const CONTRACT = 'CD37GB5NIHBI5EGUNIJXEHDNVDDG23HJAVSJTAKSMDQQVKJMBSK6E5EW';
const HASH = '2419cbfd2f1af27b3668b1fac2c468dedfb9927c12cb3c8a65b32213f8665b70';

function verification(
  overrides: Partial<ShownVerification> = {}
): ShownVerification {
  return {
    contract_id: CONTRACT,
    wasm_hash: HASH,
    status: 'verified',
    checked_at: '2026-10-14T13:30:48.961Z',
    verifiers: [
      {
        name: 'SCVS Dev Verifier',
        url: 'https://results.dev.example',
        status: 'verified',
      },
      {
        name: 'SCVS Staging Verifier',
        url: 'https://results.staging.example',
        status: 'verified',
      },
    ],
    source: {
      url: 'https://results.staging.example/sources/ecf4bc7d.tar.gz',
      sha256:
        'ecf4bc7db300358330af9bc1a272267f1c870a849b68db0f768bcea4b6078533',
    },
    build: {
      package: 'verified-demo',
      manifest_path: 'contracts/verified-demo/Cargo.toml',
      image: 'registry.example/env@sha256:2e21e7a2',
      options: ['--locked', '--package=verified-demo'],
      arguments: [],
      verified_at: '2026-09-30T10:27:04.170Z',
      report_url: 'https://results.staging.example/reports/r.json',
    },
    ...overrides,
  };
}

const LIB_RS = 'source/contracts/verified-demo/src/lib.rs';
const files: SourceFile[] = [
  { path: 'source/Cargo.toml', size: 10, content: '[workspace]\n' },
  { path: LIB_RS, size: 11, content: '#![no_std]\n' },
];

// The same contract after an upgrade: another archive, other files.
const UPGRADED_LIB_RS = 'source/contracts/verified-demo-v2/src/lib.rs';
const upgradedFiles: SourceFile[] = [
  { path: UPGRADED_LIB_RS, size: 5, content: '// 2\n' },
];
const upgraded = verification({
  source: {
    url: 'https://results.staging.example/sources/2419cbfd.tar.gz',
    sha256: '2419cbfd2f1af27b3668b1fac2c468dedfb9927c12cb3c8a65b32213f8665b70',
  },
});

const MIB = 1024 * 1024;

/**
 * A read that stays in mid-download until `finish` or `fail`; `progress`
 * reports bytes to the tab.
 */
function pendingRead() {
  let resolveRead: (read: SourceFile[]) => void = () => undefined;
  let rejectRead: (error: Error) => void = () => undefined;
  archive.readSourceArchive.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      resolveRead = resolve;
      rejectRead = reject;
    })
  );
  return {
    finish: () => act(async () => resolveRead(files)),
    fail: () => act(async () => rejectRead(new Error('boom'))),
    progress: (p: DownloadProgress) =>
      act(() => archive.readSourceArchive.mock.lastCall?.[2](p)),
  };
}

/** Keeps, retries and refetches answers as the app does (QueryProvider.tsx). */
function appLikeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        gcTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: 1,
        retryDelay: 1,
      },
    },
  });
}

beforeEach(() => {
  archive.readSourceArchive.mockReset();
  archive.readSourceArchive.mockResolvedValue(files);
});

afterEach(() => {
  vi.useRealTimers();
  focusManager.setFocused(undefined);
  onlineManager.setOnline(true);
});

describe('isShownVerification', () => {
  it.each<[VerificationStatus, boolean]>([
    ['verified', true],
    ['verified_private', true],
    ['mismatched', false],
    ['disputed', false],
    ['unverified', false],
    ['none', false],
    ['unavailable', false],
  ])('%s → %s', (status, shown) => {
    expect(isShownVerification(verification({ status }))).toBe(shown);
  });

  it('a verified status without a hash is not shown', () => {
    expect(isShownVerification({ ...verification(), wasm_hash: null })).toBe(
      false
    );
  });

  it('nothing is not shown', () => {
    expect(isShownVerification(undefined)).toBe(false);
  });
});

describe('VerifiedCode tab', () => {
  it('names the verifiers, the package and the attribution', () => {
    renderWithProviders(<VerifiedCode verification={verification()} />);

    expect(screen.getByText('Verified')).toBeInTheDocument();
    expect(screen.getByText('package verified-demo')).toBeInTheDocument();
    expect(screen.getByText(/Source verification by/)).toBeInTheDocument();
    // Each verifier its own chip: the toolbar and the attribution.
    expect(screen.getAllByText('SCVS Dev Verifier')).toHaveLength(2);
    expect(screen.getAllByText('SCVS Staging Verifier')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'BlockSmith' })).toHaveAttribute(
      'href',
      'https://sv.blocksmith.co'
    );
    expect(screen.getByText(/2419cbfd…665b70/)).toBeInTheDocument();
  });

  it('downloads the published archive', () => {
    renderWithProviders(<VerifiedCode verification={verification()} />);

    expect(
      screen.getByRole('link', { name: 'Download source' })
    ).toHaveAttribute(
      'href',
      'https://results.staging.example/sources/ecf4bc7d.tar.gz'
    );
  });

  it('never links a non-http URL from the third-party answer', () => {
    renderWithProviders(
      <VerifiedCode
        verification={verification({
          source: { url: 'javascript:alert(1)', sha256: 'aa' },
        })}
      />
    );

    expect(screen.queryByRole('link', { name: /Download source/ })).toBeNull();
  });

  it('opens the built package and counts the files', async () => {
    renderWithProviders(<VerifiedCode verification={verification()} />);

    expect(await screen.findByText(LIB_RS)).toBeInTheDocument();
    expect(
      screen.getByText(/2 files · 21 B unpacked · matches the published sha256/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(1);
    expect(archive.readSourceArchive).toHaveBeenCalledWith(
      verification().source,
      expect.any(AbortSignal),
      expect.any(Function)
    );
  });

  it('opens the package the build recipe names', async () => {
    archive.readSourceArchive.mockResolvedValueOnce([
      { path: 'a/src/lib.rs', size: 10, content: 'mod other;' },
      {
        path: 'b/Cargo.toml',
        size: 24,
        content: '[package]\nname = "verified-demo"\n',
      },
      { path: 'b/src/lib.rs', size: 10, content: 'mod built;' },
    ]);
    renderWithProviders(<VerifiedCode verification={verification()} />);

    expect(await screen.findByText('b/src/lib.rs')).toBeInTheDocument();
  });

  it('says so when two folders hold the built package', async () => {
    const copy = (folder: string): SourceFile[] => [
      {
        path: `source/${folder}/Cargo.toml`,
        size: 32,
        content: '[package]\nname = "verified-demo"\n',
      },
      { path: `source/${folder}/src/lib.rs`, size: 5, content: '// x\n' },
    ];
    archive.readSourceArchive.mockResolvedValueOnce([
      ...copy('old'),
      ...copy('token'),
    ]);
    renderWithProviders(<VerifiedCode verification={verification()} />);

    const note = await screen.findByText(/which of these files it built/);
    expect(note).toHaveTextContent('source/old/src/lib.rs');
    expect(note).toHaveTextContent('source/token/src/lib.rs');
    // Any of them can be open: the address or a click chooses.
    expect(note).not.toHaveTextContent(/is open/);
    expect(screen.getByText('source/old/src/lib.rs')).toBeInTheDocument();
  });

  it('says so when the built package is not found', async () => {
    renderWithProviders(<VerifiedCode verification={verification()} />);
    expect(
      await screen.findByText(/built package could not be found/)
    ).toBeInTheDocument();
  });

  it('says nothing when the built package is known', async () => {
    archive.readSourceArchive.mockResolvedValueOnce([
      {
        path: 'source/Cargo.toml',
        size: 32,
        content: '[package]\nname = "verified-demo"\n',
      },
      { path: 'source/src/lib.rs', size: 5, content: '// x\n' },
    ]);
    renderWithProviders(<VerifiedCode verification={verification()} />);
    expect(await screen.findByText('source/src/lib.rs')).toBeInTheDocument();
    expect(screen.queryByText(/which of these files it built/)).toBeNull();
    expect(screen.queryByText(/could not be found/)).toBeNull();
  });

  it('keeps the build recipe collapsed until asked', async () => {
    renderWithProviders(<VerifiedCode verification={verification()} />);

    const recipe = await screen.findByRole('button', { name: /Build recipe/ });
    expect(screen.queryByText('Cargo manifest')).toBeNull();
    await userEvent.click(recipe);
    expect(screen.getByText('Cargo manifest')).toBeInTheDocument();
    expect(
      screen.getByText(
        'ecf4bc7db300358330af9bc1a272267f1c870a849b68db0f768bcea4b6078533'
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText('empty list — the default, contract build')
    ).toBeInTheDocument();
    // One element per build option, so each reads on its own line.
    expect(screen.getByText('--locked')).toBeInTheDocument();
    expect(screen.getByText('--package=verified-demo')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /Full verification report/ })
    ).toBeInTheDocument();
  });

  it('keeps a build recipe opened during the download open after the files load', async () => {
    const { progress, finish } = pendingRead();
    renderWithProviders(<VerifiedCode verification={verification()} />);
    await userEvent.click(screen.getByRole('button', { name: /Build recipe/ }));

    progress({ received: 12 * MIB, total: 50 * MIB });
    await screen.findByRole('progressbar');
    expect(screen.getByText('Cargo manifest')).toBeInTheDocument();

    await finish();
    expect(await screen.findByText(LIB_RS)).toBeInTheDocument();
    expect(screen.getByText('Cargo manifest')).toBeInTheDocument();
  });

  it('opens the build recipe after a failed download', async () => {
    archive.readSourceArchive.mockRejectedValueOnce(new Error('boom'));
    renderWithProviders(<VerifiedCode verification={verification()} />);
    await screen.findByRole('button', { name: 'Try again' });

    await userEvent.click(screen.getByRole('button', { name: /Build recipe/ }));
    expect(screen.getByText('Cargo manifest')).toBeInTheDocument();
    expect(screen.getByText('Source archive sha256')).toBeInTheDocument();
  });

  it('shows no build recipe at any moment when none is published', async () => {
    const { progress, fail } = pendingRead();
    renderWithProviders(
      <VerifiedCode verification={verification({ build: null })} />
    );
    expect(screen.queryByText(/Build recipe/)).toBeNull();

    progress({ received: 12 * MIB, total: 50 * MIB });
    await screen.findByRole('progressbar');
    expect(screen.queryByText(/Build recipe/)).toBeNull();

    await fail();
    const tryAgain = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByText(/Build recipe/)).toBeNull();

    await userEvent.click(tryAgain);
    await screen.findByText(LIB_RS);
    expect(screen.queryByText(/Build recipe/)).toBeNull();
  });

  it('shows every recipe value exactly as published', async () => {
    // Values come from a third party: nothing collapsed, joined or replaced.
    const exact = { normalizer: (t: string) => t };
    renderWithProviders(
      <VerifiedCode
        verification={verification({
          build: {
            package: 'verified-demo',
            manifest_path: '',
            image: '—',
            options: ['--features=a  b', '', '--x\n--y'],
            arguments: ['a b', 'c'],
            verified_at: '2026-10-01T12:00:00.123456+02:00',
            report_url: null,
          },
        })}
      />
    );
    await userEvent.click(
      await screen.findByRole('button', { name: /Build recipe/ })
    );

    expect(screen.getByText('--features=a  b', exact)).toBeInTheDocument();
    expect(screen.getByText('--x\n--y', exact)).toBeInTheDocument();
    // Two arguments stay two, and `a b` stays one.
    expect(screen.getByText('a b', exact)).toBeInTheDocument();
    expect(screen.getByText('c', exact)).toBeInTheDocument();
    // A published dash is a value, not our "missing" wording.
    expect(screen.getByText('—', exact)).toBeInTheDocument();
    expect(screen.queryByText('not published')).toBeNull();
    // The timestamp as published, not re-formatted.
    expect(
      screen.getByText('2026-10-01T12:00:00.123456+02:00', exact)
    ).toBeInTheDocument();
    // The empty manifest and the empty option each still take a frame.
    expect(screen.queryByText(/not given/)).toBeNull();
  });

  it('words a missing value apart from any published one', async () => {
    renderWithProviders(
      <VerifiedCode
        verification={verification({
          build: {
            package: null,
            manifest_path: null,
            image: null,
            options: [],
            arguments: [],
            verified_at: null,
            report_url: null,
          },
        })}
      />
    );
    await userEvent.click(
      await screen.findByRole('button', { name: /Build recipe/ })
    );

    expect(screen.getAllByText('not published')).toHaveLength(2);
    expect(screen.getByText('not given')).toBeInTheDocument();
    expect(
      screen.getByText('not given — the workspace root')
    ).toBeInTheDocument();
    expect(screen.getByText('none')).toBeInTheDocument();
    expect(
      screen.getByText('empty list — the default, contract build')
    ).toBeInTheDocument();
  });

  it('says the source is not published for verified_private, and fetches nothing', () => {
    renderWithProviders(
      <VerifiedCode
        verification={verification({
          status: 'verified_private',
          source: null,
        })}
      />
    );

    expect(
      screen.getByText('Verified — the source code is not published.')
    ).toBeInTheDocument();
    // The verifiers are named in the toolbar and the attribution only.
    expect(screen.getAllByText('SCVS Dev Verifier')).toHaveLength(2);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(archive.readSourceArchive).not.toHaveBeenCalled();
  });

  it('shows the download progress while it waits', async () => {
    const { progress } = pendingRead();
    renderWithProviders(<VerifiedCode verification={verification()} />);
    // Until the first bytes arrive the size is unknown: a skeleton, no bar.
    expect(screen.queryByRole('progressbar')).toBeNull();

    progress({ received: 12 * MIB, total: Math.round(51.9 * MIB) });
    expect(
      await screen.findByText('Downloading source: 12.0 MB of 51.9 MB')
    ).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    expect(screen.queryByText(LIB_RS)).toBeNull();
  });

  it.each<[received: number, total: number, text: string]>([
    [0, 1023, '0 B of 1023 B'],
    [512, 1024, '512 B of 1 KB'],
    [10 * 1024, 1023 * 1024, '10 KB of 1023 KB'],
    [1023 * 1024, MIB, '1023 KB of 1.0 MB'],
    [1.5 * MIB, 100 * MIB, '1.5 MB of 100.0 MB'],
  ])('writes %i of %i bytes as "%s"', async (received, total, text) => {
    const { progress } = pendingRead();
    renderWithProviders(<VerifiedCode verification={verification()} />);

    progress({ received, total });
    expect(
      await screen.findByText(`Downloading source: ${text}`)
    ).toBeInTheDocument();
  });

  it('shows the query error state, and "Try again" reads once more', async () => {
    archive.readSourceArchive.mockRejectedValueOnce(new Error('boom'));
    renderWithProviders(<VerifiedCode verification={verification()} />);

    const tryAgain = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByText(/We couldn't load this data/)).toBeInTheDocument();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(1);

    await userEvent.click(tryAgain);
    expect(await screen.findByText(LIB_RS)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(2);
  });

  it.each([ARCHIVE_NOT_VERIFIED, ARCHIVE_UNREADABLE])(
    'says why an archive is not shown, without "Try again": %s',
    async (reason) => {
      archive.readSourceArchive.mockRejectedValueOnce(
        new SourceArchiveError(reason)
      );
      renderWithProviders(<VerifiedCode verification={verification()} />);

      expect(await screen.findByText(reason)).toBeInTheDocument();
      expect(screen.queryByText(/temporary issue/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      // The verifier's result is about the code on chain: it stands.
      expect(screen.getByText('Verified')).toBeInTheDocument();
    }
  );

  // An archive can be tens of MB: only the visitor starts another download.
  it.each<[event: string, happen: () => void]>([
    ['on its own', () => undefined],
    [
      'when the visitor returns to the window',
      () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      },
    ],
    [
      'when the network reconnects',
      () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      },
    ],
  ])('a failed download is not repeated %s', async (_event, happen) => {
    archive.readSourceArchive.mockRejectedValue(new Error('boom'));
    renderWithProviders(<VerifiedCode verification={verification()} />, {
      queryClient: appLikeQueryClient(),
    });
    await screen.findByRole('button', { name: 'Try again' });

    await act(async () => happen());
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(1);

    archive.readSourceArchive.mockResolvedValue(files);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(LIB_RS)).toBeInTheDocument();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(2);
  });

  it("does not read the archive again from another verifier's copy", async () => {
    const { rerender } = renderWithProviders(
      <VerifiedCode verification={verification()} />
    );
    await screen.findByText(LIB_RS);

    rerender(
      <VerifiedCode
        verification={verification({
          source: {
            ...verification().source!,
            url: 'https://results.other.example/sources/ecf4bc7d.tar.gz',
          },
        })}
      />
    );
    expect(screen.getByText(LIB_RS)).toBeInTheDocument();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(1);
  });

  it('"Try again" does not show the progress of the failed attempt', async () => {
    archive.readSourceArchive.mockImplementationOnce(
      async (_source, _signal, onProgress) => {
        onProgress({ received: 12 * MIB, total: 50 * MIB });
        throw new Error('boom');
      }
    );
    pendingRead();
    renderWithProviders(<VerifiedCode verification={verification()} />);

    await userEvent.click(
      await screen.findByRole('button', { name: 'Try again' })
    );
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Downloading source/)).toBeNull();
  });

  it('leaving the tab stops the download', async () => {
    pendingRead();
    const { unmount } = renderWithProviders(
      <VerifiedCode verification={verification()} />
    );
    await waitFor(() =>
      expect(archive.readSourceArchive).toHaveBeenCalledTimes(1)
    );
    const signal = archive.readSourceArchive.mock.calls[0][1];
    expect(signal.aborted).toBe(false);

    unmount();
    expect(signal.aborted).toBe(true);
  });

  it('does not read the archive again after a few minutes on another tab', async () => {
    const queryClient = appLikeQueryClient();
    const { unmount } = renderWithProviders(
      <VerifiedCode verification={verification()} />,
      { queryClient }
    );
    await screen.findByText(LIB_RS);

    // The app keeps an unused answer for five minutes.
    vi.useFakeTimers();
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
    renderWithProviders(<VerifiedCode verification={verification()} />, {
      queryClient,
    });
    await act(() => vi.advanceTimersByTimeAsync(1000));

    expect(screen.getByText(LIB_RS)).toBeInTheDocument();
    expect(archive.readSourceArchive).toHaveBeenCalledTimes(1);
  });

  it('keeps two verifiers with one name as two, and names a nameless one by URL', () => {
    const v = verification({
      verifiers: [
        { name: 'Acme', url: 'https://a.example', status: 'verified' },
        { name: 'Acme', url: 'https://b.example', status: 'verified' },
        { name: '', url: 'https://c.example', status: 'verified' },
      ],
    });
    expect(verifiedByNames(v)).toEqual(['Acme', 'Acme', 'https://c.example']);
  });

  it('names as verifiers only those whose own answer is verified', () => {
    const v = verification({
      verifiers: [
        { name: 'A', url: 'https://a.example', status: 'verified' },
        { name: 'B', url: 'https://b.example', status: 'mismatched' },
      ],
    });
    expect(verifiedByNames(v)).toEqual(['A']);
  });

  it('shows the build recipe for verified_private too, without an archive hash', async () => {
    renderWithProviders(
      <VerifiedCode
        verification={verification({
          status: 'verified_private',
          source: null,
        })}
      />
    );

    await userEvent.click(
      await screen.findByRole('button', { name: /Build recipe/ })
    );
    expect(screen.getByText('Cargo manifest')).toBeInTheDocument();
    expect(screen.queryByText('Source archive sha256')).toBeNull();
  });

  it('reads the new archive when the contract is upgraded, and drops the old files', async () => {
    const { rerender } = renderWithProviders(
      <VerifiedCode verification={verification()} />
    );
    await screen.findByText(LIB_RS);

    let finishRead: (read: SourceFile[]) => void = () => undefined;
    archive.readSourceArchive.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      })
    );
    rerender(<VerifiedCode verification={upgraded} />);

    // While the new archive downloads, the old files are already gone.
    await waitFor(() =>
      expect(archive.readSourceArchive).toHaveBeenCalledTimes(2)
    );
    expect(screen.queryByText(LIB_RS)).toBeNull();
    expect(archive.readSourceArchive.mock.lastCall?.[0]).toEqual(
      upgraded.source
    );

    await act(async () => finishRead(upgradedFiles));
    expect(await screen.findByText(UPGRADED_LIB_RS)).toBeInTheDocument();
    expect(screen.queryByText(LIB_RS)).toBeNull();
  });

  it('does not show the progress of the old archive for the new one', async () => {
    const { progress } = pendingRead();
    const { rerender } = renderWithProviders(
      <VerifiedCode verification={verification()} />
    );
    progress({ received: 12 * MIB, total: 50 * MIB });
    await screen.findByText('Downloading source: 12.0 MB of 50.0 MB');

    const next = pendingRead();
    rerender(<VerifiedCode verification={upgraded} />);
    await waitFor(() =>
      expect(archive.readSourceArchive).toHaveBeenCalledTimes(2)
    );
    expect(screen.queryByText(/12\.0 MB of 50\.0 MB/)).toBeNull();

    next.progress({ received: 1 * MIB, total: 2 * MIB });
    expect(
      await screen.findByText('Downloading source: 1.0 MB of 2.0 MB')
    ).toBeInTheDocument();
  });

  it('hides the attribution when no verifier answered', () => {
    renderWithProviders(
      <VerifiedCode verification={verification({ verifiers: [] })} />
    );

    expect(screen.queryByText(/aggregated by/)).toBeNull();
  });
});
