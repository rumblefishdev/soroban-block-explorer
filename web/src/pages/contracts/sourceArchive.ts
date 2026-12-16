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
 * An archive that arrived but cannot be shown: reading it again gives the
 * same result. Its message is for the visitor.
 */
export class SourceArchiveError extends Error {}

export const ARCHIVE_NOT_VERIFIED =
  'The downloaded file is not the one the verifier checked: its sha256 is different. Its code is not shown. The "Download source" button gives this same file.';
export const ARCHIVE_UNREADABLE =
  'This browser could not unpack the archive. Its sha256 matches the published one, so you can download it and unpack it yourself.';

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
  return unpack(bytes);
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
    throw new SourceArchiveError(ARCHIVE_NOT_VERIFIED);
  }
}

/**
 * The files, sorted by path. Directories carry no source and are skipped.
 * The format is read from the first bytes, as the verifier reads it: the
 * archive's address can end in anything.
 */
export async function unpack(
  bytes: Uint8Array<ArrayBuffer>
): Promise<SourceFile[]> {
  const text = (from: number, to: number) =>
    String.fromCharCode(...bytes.subarray(from, to));
  const blob = new Blob([bytes]);
  let files: SourceFile[];
  try {
    if (text(0, 2) === '\x1f\x8b') {
      const gunzip = new DecompressionStream('gzip');
      files = await unpackTarball(blob.stream().pipeThrough(gunzip));
    } else if (
      ['PK\x03\x04', 'PK\x05\x06', 'PK\x07\x08'].includes(text(0, 4))
    ) {
      files = unpackZip(bytes);
    } else if (text(257, 262) === 'ustar') {
      files = await unpackTarball(blob.stream());
    } else {
      throw new Error('The source archive is of an unknown format');
    }
  } catch (cause) {
    throw new SourceArchiveError(ARCHIVE_UNREADABLE, { cause });
  }
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

async function unpackTarball(
  tar: ReadableStream<Uint8Array>
): Promise<SourceFile[]> {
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
