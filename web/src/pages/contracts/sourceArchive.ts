import { unzipSync } from 'fflate';
import { unpackTar } from 'modern-tar';

import type { VerifiedSourceArchive } from '@rumblefish/api-types';

/** One file of the archive. `content` is null for a file that is not UTF-8. */
export type SourceFile = {
  path: string;
  size: number;
  content: string | null;
};

/** Bytes of the archive that have arrived, and its full size. */
export type DownloadProgress = { received: number; total: number };

/**
 * Reads a verified source archive in the browser (task 0688): download,
 * compare the sha256 with the published one, unpack. Any step that fails is
 * an error.
 */
export async function readSourceArchive(
  source: VerifiedSourceArchive,
  signal: AbortSignal,
  onProgress: (progress: DownloadProgress) => void
): Promise<SourceFile[]> {
  const bytes = await download(source.url, signal, onProgress);
  await checkSha256(bytes, source.sha256);
  return unpack(bytes, source.format);
}

export async function download(
  url: string,
  signal: AbortSignal,
  onProgress: (progress: DownloadProgress) => void
): Promise<Uint8Array<ArrayBuffer>> {
  // The API checked that this address is on the verifier's host; a redirect
  // could lead off it. `no-referrer` keeps the contract page out of the
  // request; the browser still names our site.
  const response = await fetch(url, {
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal,
  });
  if (!response.ok || response.body == null) {
    throw new Error(`The source archive answered HTTP ${response.status}`);
  }
  const total = Number(response.headers.get('content-length'));
  let received = 0;
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.length;
        onProgress({ received, total });
        controller.enqueue(chunk);
      },
    })
  );
  return new Uint8Array(await new Response(counted).arrayBuffer());
}

export async function checkSha256(
  bytes: Uint8Array<ArrayBuffer>,
  expectedHex: string
): Promise<void> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let actual = '';
  for (const byte of digest) {
    actual += byte.toString(16).padStart(2, '0');
  }
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(
      `The source archive's sha256 ${actual} does not match the published ${expectedHex}`
    );
  }
}

/** The files, sorted by path. Directories carry no source and are skipped. */
export async function unpack(
  bytes: Uint8Array<ArrayBuffer>,
  format: string
): Promise<SourceFile[]> {
  let files: SourceFile[];
  switch (format) {
    case 'tar.gz':
      files = await unpackTarGz(bytes);
      break;
    case 'zip':
      files = unpackZip(bytes);
      break;
    default:
      throw new Error(`Unknown source archive format: ${format}`);
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function unpackTarGz(
  bytes: Uint8Array<ArrayBuffer>
): Promise<SourceFile[]> {
  const tar = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'));
  // `strict`: a truncated archive is an error, not a shorter list.
  const entries = await unpackTar(tar, { strict: true });
  const files: SourceFile[] = [];
  for (const { header, data } of entries) {
    // Links and tar metadata are not source; only a file always has `data`.
    if (header.type === 'file') {
      files.push(sourceFile(header.name, data as Uint8Array));
    }
  }
  return files;
}

function unpackZip(bytes: Uint8Array<ArrayBuffer>): SourceFile[] {
  const files: SourceFile[] = [];
  for (const [path, data] of Object.entries(unzipSync(bytes))) {
    // A zip names its folders with a trailing slash.
    if (!path.endsWith('/')) {
      files.push(sourceFile(path, data));
    }
  }
  return files;
}

function sourceFile(path: string, data: Uint8Array): SourceFile {
  return { path, size: data.length, content: utf8(data) };
}

/** The text of a file, or `null` when it is not UTF-8. */
function utf8(data: Uint8Array): string | null {
  try {
    // `ignoreBOM` keeps a leading byte order mark: the text is shown and
    // copied as published.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      data
    );
  } catch {
    return null;
  }
}
