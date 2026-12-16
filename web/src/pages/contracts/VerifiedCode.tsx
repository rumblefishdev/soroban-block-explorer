import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline';
import FileDownloadOutlinedIcon from '@mui/icons-material/FileDownloadOutlined';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import {
  Alert,
  Box,
  Button,
  Collapse,
  LinearProgress,
  Link,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  CardSkeleton,
  Chip,
  EmptyState,
  RelativeTimestamp,
  TransientErrorState,
} from '@rumblefish/soroban-block-explorer-ui';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type ReactNode } from 'react';

import { DisclosureRow } from '../detail/DisclosureRow.js';

import { builtLibs } from './builtPackage.js';
import { revealHidden } from './hiddenCharacters.js';
import { SourceArchiveError, readSourceArchive } from './sourceArchive.js';
import { SourceBrowser } from './SourceBrowser.js';

import type { DownloadProgress, SourceFile } from './sourceArchive.js';
import type {
  BuildRecipe,
  SourceVerificationResponse,
  VerifiedSourceArchive,
} from '@rumblefish/api-types';

const BLOCKSMITH_URL = 'https://sv.blocksmith.co';

/** A verification the tab exists for: always about a hash. */
export type ShownVerification = SourceVerificationResponse & {
  wasm_hash: string;
};

/** The two states the tab exists for; everything else shows nothing. */
export function isShownVerification(
  v: SourceVerificationResponse | undefined
): v is ShownVerification {
  return (
    (v?.status === 'verified' || v?.status === 'verified_private') &&
    v.wasm_hash != null
  );
}

/** Third-party URLs become links only over http(s) — never `javascript:`. */
const safeHref = (url: string | null | undefined): string | undefined =>
  url != null && /^https?:\/\//i.test(url) ? url : undefined;

/**
 * The verifiers whose own answer is `verified`, one entry each — two with
 * the same name stay two. A verifier is named as it names itself; without
 * a name, by its URL (its identity). Hidden characters are made visible.
 */
export const verifiedByNames = (v: SourceVerificationResponse): string[] =>
  v.verifiers
    .filter((x) => x.status === 'verified')
    .map((x) => revealHidden(x.name != null && x.name !== '' ? x.name : x.url));

/** Each name its own chip, so no name can read as two ("Acme, Inc."). */
export function VerifierChips({ names }: { names: string[] }) {
  return (
    <>
      {names.map((n, i) => (
        <Chip
          key={i}
          size="sm"
          color="neutral"
          label={<bdi style={{ whiteSpace: 'pre' }}>{n}</bdi>}
        />
      ))}
    </>
  );
}

const shortHash = (h: string) => `${h.slice(0, 8)}…${h.slice(-6)}`;

/** Same line, typography and colour as "WASM decompilation provided by Inferara". */
function Attribution({
  verification,
}: {
  verification: SourceVerificationResponse;
}) {
  const names = verifiedByNames(verification);
  if (names.length === 0) return null;
  return (
    <Typography
      variant="bodyXsRegular"
      component="div"
      sx={(theme) => ({
        color: theme.palette.text.tertiary,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 0.5,
      })}
    >
      Source verification by <VerifierChips names={names} /> · aggregated by{' '}
      <Link
        href={BLOCKSMITH_URL}
        target="_blank"
        rel="noopener noreferrer"
        color="inherit"
      >
        BlockSmith
      </Link>
    </Typography>
  );
}

function Toolbar({
  verification,
}: {
  verification: SourceVerificationResponse;
}) {
  const { build, source } = verification;
  const download = safeHref(source?.url);
  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      sx={{ flexWrap: 'wrap', rowGap: 1 }}
    >
      <Chip size="sm" color="emerald" label="Verified" />
      <VerifierChips names={verifiedByNames(verification)} />
      {build?.package != null && (
        <Tooltip
          title={
            build.manifest_path ? `Cargo manifest: ${build.manifest_path}` : ''
          }
          arrow
        >
          <Chip size="sm" color="neutral" label={`package ${build.package}`} />
        </Tooltip>
      )}
      <Box sx={{ flexGrow: 1 }} />
      {download != null && source != null && (
        <Button
          size="small"
          color="inherit"
          startIcon={<FileDownloadOutlinedIcon />}
          href={download}
          rel="noopener noreferrer"
        >
          Download source
        </Button>
      )}
    </Stack>
  );
}

/** One label · value row of the recipe. */
function RecipeRow({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={{ xs: 0.5, sm: 1 }}
      alignItems={{ xs: 'flex-start', sm: 'baseline' }}
    >
      <Typography
        variant="bodyXsMedium"
        sx={(theme) => ({
          color: theme.palette.text.secondary,
          minWidth: { sm: 150 },
          flexShrink: 0,
        })}
      >
        {label}
      </Typography>
      <Stack spacing={0.5} alignItems="flex-start" sx={{ minWidth: 0 }}>
        {children}
      </Stack>
    </Stack>
  );
}

/**
 * A value exactly as the verifier published it: every space and newline
 * kept, its text direction isolated, inside a frame so nothing in it can
 * pass for a label. An empty string still shows as an empty frame.
 */
function Value({ text }: { text: string }) {
  return (
    <Typography
      variant="bodyXsRegular"
      component="span"
      sx={(theme) => ({
        display: 'block',
        minHeight: '1.5em',
        minWidth: '2ch',
        px: 0.75,
        borderRadius: `${theme.shape.radius.s}px`,
        borderLeft: `2px solid ${theme.palette.stroke.default}`,
        backgroundColor: theme.palette.surface.grayMainAlt,
        color: theme.palette.text.secondary,
        fontFamily: 'monospace',
        whiteSpace: 'pre-wrap',
        // Visual break points only; the copied text is unchanged.
        overflowWrap: 'anywhere',
        unicodeBidi: 'isolate',
      })}
    >
      {revealHidden(text)}
    </Typography>
  );
}

/** Our own words for a missing value — never in a frame, so they cannot be
 *  mistaken for something the verifier published. */
function Missing({ children }: { children: ReactNode }) {
  return (
    <Typography
      variant="bodyXsRegular"
      component="span"
      sx={(theme) => ({
        color: theme.palette.text.tertiary,
        fontStyle: 'italic',
      })}
    >
      {children}
    </Typography>
  );
}

/** A published list: one frame per element, in order. */
function ValueList({ items, empty }: { items: string[]; empty: string }) {
  if (items.length === 0) return <Missing>{empty}</Missing>;
  return (
    <>
      {items.map((item, i) => (
        <Value key={i} text={item} />
      ))}
    </>
  );
}

/** The recipe to reproduce the build, in the Decompilation tab's
 *  "Binary features" box, collapsed behind the same chevron as the tree. */
function BuildRecipeBox({
  build,
  sha256,
}: {
  build: BuildRecipe;
  /** The archive's sha256 — absent when the source is not published. */
  sha256?: string;
}) {
  const [open, setOpen] = useState(false);
  const report = safeHref(build.report_url);
  return (
    <Stack
      spacing={1}
      sx={(theme) => ({
        p: 1.5,
        borderRadius: `${theme.shape.radius.s}px`,
        border: `1px solid ${theme.palette.stroke.default}`,
      })}
    >
      <DisclosureRow
        open={open}
        onToggle={() => setOpen((o) => !o)}
        label="Build recipe"
      />
      <Collapse in={open} unmountOnExit>
        <Stack spacing={1.25}>
          <RecipeRow label="Verified at">
            {build.verified_at != null ? (
              <Stack direction="row" spacing={1} alignItems="baseline">
                <Value text={build.verified_at} />
                <Missing>
                  <RelativeTimestamp
                    timestamp={build.verified_at}
                    variant="bodyXsRegular"
                  />
                </Missing>
              </Stack>
            ) : (
              <Missing>not published</Missing>
            )}
          </RecipeRow>
          <RecipeRow label="Package">
            {build.package != null ? (
              <Value text={build.package} />
            ) : (
              <Missing>not given</Missing>
            )}
          </RecipeRow>
          <RecipeRow label="Cargo manifest">
            {build.manifest_path != null ? (
              <Value text={build.manifest_path} />
            ) : (
              <Missing>not given — the workspace root</Missing>
            )}
          </RecipeRow>
          <RecipeRow label="Build image">
            {build.image != null ? (
              <Value text={build.image} />
            ) : (
              <Missing>not published</Missing>
            )}
          </RecipeRow>
          <RecipeRow label="Build options">
            <ValueList items={build.options} empty="none" />
          </RecipeRow>
          <RecipeRow label="Build arguments">
            <ValueList
              items={build.arguments}
              empty="empty list — the default, contract build"
            />
          </RecipeRow>
          {sha256 != null && (
            <RecipeRow label="Source archive sha256">
              <Value text={sha256} />
            </RecipeRow>
          )}
          {report != null && (
            <Typography variant="bodyXsRegular">
              <Link
                href={report}
                target="_blank"
                rel="noopener noreferrer"
                color="inherit"
              >
                Full verification report
              </Link>
            </Typography>
          )}
        </Stack>
      </Collapse>
    </Stack>
  );
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function StatsLine({ files }: { files: SourceFile[] }) {
  const bytes = files.reduce((s, f) => s + f.size, 0);
  return (
    <Typography
      variant="bodyXsRegular"
      sx={(theme) => ({ color: theme.palette.text.tertiary })}
    >
      {files.length} files · {formatSize(bytes)} unpacked · matches the
      published sha256
    </Typography>
  );
}

function DownloadBar({ received, total }: DownloadProgress) {
  return (
    <Stack spacing={1}>
      <Typography
        variant="bodyXsRegular"
        sx={(theme) => ({ color: theme.palette.text.tertiary })}
      >
        Downloading source: {formatSize(received)} of {formatSize(total)}
      </Typography>
      <LinearProgress
        variant="determinate"
        color="secondary"
        value={(received / total) * 100}
        aria-label="Downloading source"
      />
    </Stack>
  );
}

function PublishedSource({
  source,
  build,
}: {
  source: VerifiedSourceArchive;
  build: BuildRecipe | null | undefined;
}) {
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const { data, error, isPending, refetch } = useQuery({
    queryKey: ['source-archive', source.sha256],
    // Passing the signal stops the download when the user leaves the tab.
    queryFn: ({ signal }) => {
      // A second attempt starts from zero, not where the first one failed.
      setProgress(null);
      return readSourceArchive(source, signal, setProgress);
    },
    // The key is the archive's sha256: its content never changes.
    staleTime: Infinity,
    // An archive can be tens of megabytes: after a failure the next download
    // starts only when the user asks for it with "Try again".
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (isPending) {
    return progress == null ? <CardSkeleton /> : <DownloadBar {...progress} />;
  }
  if (error instanceof SourceArchiveError) {
    return (
      <EmptyState
        icon={<ErrorOutlineIcon />}
        variant="error"
        title="Source not shown"
        description={error.message}
      />
    );
  }
  if (data == null) {
    return <TransientErrorState onRetry={() => void refetch()} />;
  }
  return (
    <>
      <StatsLine files={data} />
      <ArchiveFiles files={data} build={build} />
    </>
  );
}

/** The files, with a note when it is not certain which of them were built. */
function ArchiveFiles({
  files,
  build,
}: {
  files: SourceFile[];
  build: BuildRecipe | null | undefined;
}) {
  const libs = useMemo(
    () => builtLibs(files, build?.package, build?.manifest_path),
    [files, build?.package, build?.manifest_path]
  );
  return (
    <>
      {libs.length === 0 && (
        <Alert severity="warning">
          The built package could not be found in this archive. The file opened
          first may not be part of it.
        </Alert>
      )}
      {libs.length > 1 && (
        <Alert severity="warning">
          The verifier does not say which of these files it built:{' '}
          {libs.map((lib) => revealHidden(lib.path)).join(', ')}. The first one
          is open.
        </Alert>
      )}
      <SourceBrowser files={files} built={libs[0]} />
    </>
  );
}

/**
 * Verified Code tab (task 0639): source code an independent verifier
 * rebuilt to the exact on-chain WASM. Our API names the archive, as the
 * BlockSmith Query API publishes it; the browser downloads and unpacks it.
 * Built from the Decompilation tab's parts (`ContractCode.tsx`): chip
 * toolbar with Download on the right, one Alert, a stats line, a bordered
 * details box, `CodeHighlight` with `CopyButton`, the attribution line.
 *
 * Mounted only for `verified` and `verified_private` — results that did not
 * reproduce the on-chain code show nothing anywhere.
 */
export function VerifiedCode({
  verification,
}: {
  verification: ShownVerification;
}) {
  return (
    <Stack spacing={1.5} sx={{ p: 2 }}>
      <Toolbar verification={verification} />
      <Alert severity="success" icon={<InfoOutlinedIcon fontSize="small" />}>
        {verification.source != null ? (
          <>
            Verified source — rebuilding this source reproduces the on-chain
            WASM <code>{shortHash(verification.wasm_hash)}</code> byte for byte.
          </>
        ) : (
          'Verified — the source code is not published.'
        )}
      </Alert>
      {verification.build != null && (
        <BuildRecipeBox
          build={verification.build}
          sha256={verification.source?.sha256}
        />
      )}
      {verification.source != null && (
        <PublishedSource
          key={verification.source.sha256}
          source={verification.source}
          build={verification.build}
        />
      )}
      <Attribution verification={verification} />
    </Stack>
  );
}
