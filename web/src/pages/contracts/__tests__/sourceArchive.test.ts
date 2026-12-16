// @vitest-environment node
// (jsdom's Blob has no stream(), which every browser has.)
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import { gzipSync, zipSync } from 'fflate';
import { packTar } from 'modern-tar';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  checkSha256,
  download,
  readSourceArchive,
  unpack,
  type DownloadProgress,
} from '../sourceArchive.js';

const ARCHIVE_URL = 'https://results.example/sources/a.tar.gz';
const BOM = String.fromCharCode(0xfeff);
const notAborted = new AbortController().signal;
const ignoreProgress = () => undefined;

function utf8(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

/** A `.tar.gz` holding `entries`, plus one directory entry that must be skipped. */
async function tarGz(
  entries: [path: string, body: Uint8Array<ArrayBuffer>][]
): Promise<Uint8Array<ArrayBuffer>> {
  const tar = await packTar([
    { header: { name: 'source/', size: 0, type: 'directory' } },
    ...entries.map(([path, body]) => ({
      header: { name: path, size: body.length, type: 'file' as const },
      body,
    })),
  ]);
  return new Uint8Array(gzipSync(tar));
}

/** A zip holding `files`, plus one directory entry that must be skipped. */
function zip(
  files: Record<string, Uint8Array<ArrayBuffer>>
): Uint8Array<ArrayBuffer> {
  return new Uint8Array(zipSync({ 'contracts/': new Uint8Array(0), ...files }));
}

/**
 * One tar entry written byte by byte from the POSIX ustar layout, for the
 * entries `packTar` cannot be told to write: header block, then the body
 * padded to 512 bytes. Type flags: 0 file, 2 symlink, g pax global, x pax.
 */
function rawEntry(
  type: '0' | '2' | 'g' | 'x',
  name: string,
  body: string,
  { prefix = '', linkName = '' } = {}
): Buffer {
  const header = Buffer.alloc(512);
  const size = Buffer.byteLength(body);
  header.write(name, 0, 100);
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(size.toString(8).padStart(11, '0') + '\0', 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148); // the checksum counts its own field as spaces
  header.write(type, 156);
  header.write(linkName, 157, 100);
  header.write('ustar\0' + '00', 257);
  header.write(prefix, 345, 155);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148);

  const paddedBody = Buffer.alloc(Math.ceil(size / 512) * 512);
  paddedBody.write(body);
  return Buffer.concat([header, paddedBody]);
}

/** Closes the tar with its two empty blocks and compresses it. */
function rawTarGz(entries: Buffer[]): Uint8Array<ArrayBuffer> {
  return new Uint8Array(
    gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]))
  );
}

function serve(status: number, body: Uint8Array<ArrayBuffer> | null) {
  const fetchStub = vi.fn<typeof fetch>(
    async () =>
      new Response(body, {
        status,
        headers: { 'content-length': String(body?.length ?? 0) },
      })
  );
  vi.stubGlobal('fetch', fetchStub);
  return fetchStub;
}

/**
 * A real local server that sends `body` in eight chunks, 20 ms apart, with a
 * Content-Length. Returns the URL; the server closes with the test.
 */
async function serveInChunks(body: Uint8Array<ArrayBuffer>): Promise<string> {
  const chunkSize = Math.ceil(body.length / 8);
  const server = createServer(async (_request, response) => {
    response.writeHead(200, { 'content-length': body.length });
    for (let start = 0; start < body.length; start += chunkSize) {
      if (response.destroyed) return; // the client left
      response.write(body.subarray(start, start + chunkSize));
      await sleep(20);
    }
    response.end();
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/archive`;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('unpack', () => {
  it('unpacks tar.gz sorted and skips directories', async () => {
    const bytes = await tarGz([
      ['source/src/lib.rs', utf8('#![no_std]\n')],
      ['source/Cargo.toml', utf8('[package]\n')],
      ['source/build.rs', utf8('x\n')],
    ]);
    expect(await unpack(bytes)).toEqual([
      // Byte order: capitals come first.
      { path: 'source/Cargo.toml', size: 10, content: '[package]\n' },
      { path: 'source/build.rs', size: 2, content: 'x\n' },
      { path: 'source/src/lib.rs', size: 11, content: '#![no_std]\n' },
    ]);
  });

  it('unpacks zip and skips directories', async () => {
    const bytes = zip({
      'contracts/workers/dvn/src/lib.rs': utf8('pub mod dvn;\n'),
    });
    expect(await unpack(bytes)).toEqual([
      {
        path: 'contracts/workers/dvn/src/lib.rs',
        size: 13,
        content: 'pub mod dvn;\n',
      },
    ]);
  });

  it('non-UTF-8 file stays listed without text', async () => {
    const bytes = await tarGz([
      ['source/logo.png', new Uint8Array([0x89, 0x50, 0xff, 0xfe])],
    ]);
    expect(await unpack(bytes)).toEqual([
      { path: 'source/logo.png', size: 4, content: null },
    ]);
  });

  it('garbage is corrupt, not empty', async () => {
    const garbage = utf8('not an archive');
    await expect(unpack(garbage)).rejects.toThrow();
  });

  it('metadata and links are not files', async () => {
    // As `tar -x` leaves them: a pax global header (the demo contract's
    // archive holds one with the git commit id) and a link make no file.
    const bytes = rawTarGz([
      rawEntry(
        'g',
        'pax_global_header',
        '52 comment=7bd0765afdca5f99fbbec403d4b45cc3dbb05524\n'
      ),
      rawEntry('2', 'README.md', '', { linkName: '../README.md' }),
      rawEntry('0', 'source/a.rs', 'x\n'),
    ]);
    expect(await unpack(bytes)).toEqual([
      { path: 'source/a.rs', size: 2, content: 'x\n' },
    ]);
  });

  it('a zip path listed twice keeps one copy', async () => {
    // Published zips have listed one file up to six times, identical copies. An
    // object cannot hold a name twice, so the second name is rewritten in the
    // finished bytes (same length; names are not checksummed).
    const twoFiles = zip({
      'source/a.rs': utf8('one\n'),
      'source/b.rs': utf8('one\n'),
    });
    const renamed = Buffer.from(twoFiles)
      .toString('latin1')
      .replaceAll('source/b.rs', 'source/a.rs');
    const bytes = new Uint8Array(Buffer.from(renamed, 'latin1'));
    expect(await unpack(bytes)).toEqual([
      { path: 'source/a.rs', size: 4, content: 'one\n' },
    ]);
  });

  it('a truncated tar.gz rejects', async () => {
    // The gzip itself is intact; the tar inside ends 500 bytes into the
    // second file, after a first file that is whole.
    const whole = rawEntry('0', 'source/a.rs', 'x\n');
    const cut = rawEntry('0', 'source/b.rs', 'b'.repeat(2000)).subarray(
      0,
      1012
    );
    const bytes = new Uint8Array(gzipSync(Buffer.concat([whole, cut])));
    await expect(unpack(bytes)).rejects.toThrow();
  });

  it('a byte order mark at the start of a file is kept', async () => {
    const text = `${BOM}pub mod dvn;\n`;
    const expected = [{ path: 'source/lib.rs', size: 16, content: text }];
    const tar = await tarGz([['source/lib.rs', utf8(text)]]);
    expect(await unpack(tar)).toEqual(expected);
    const zipped = zip({ 'source/lib.rs': utf8(text) });
    expect(await unpack(zipped)).toEqual(expected);
  });

  it('unpacks a tar without compression', async () => {
    const tar = Buffer.concat([
      rawEntry('0', 'source/a.rs', 'x\n'),
      Buffer.alloc(1024),
    ]);
    expect(await unpack(new Uint8Array(tar))).toEqual([
      { path: 'source/a.rs', size: 2, content: 'x\n' },
    ]);
  });

  it('a tar whose first path starts with "PK" is not a zip', async () => {
    const tar = Buffer.concat([
      rawEntry('0', 'PKG/a.rs', 'x\n'),
      Buffer.alloc(1024),
    ]);
    expect(await unpack(new Uint8Array(tar))).toEqual([
      { path: 'PKG/a.rs', size: 2, content: 'x\n' },
    ]);
  });

  it('a format it does not know rejects', async () => {
    // The first bytes of an xz file.
    const xz = new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
    await expect(unpack(xz)).rejects.toThrow('format');
  });
});

// A tar header has 100 bytes for the name. Published archives hold both ways
// around that limit; their longest path is 224 characters, as here.
describe('a path longer than 100 characters keeps its whole name', () => {
  const directory = 'source' + '/nested-directory'.repeat(7);
  const fileName = 'f'.repeat(95) + '.rs';
  const longPath = `${directory}/${fileName}`;

  it('stored through the ustar prefix field', async () => {
    expect(longPath).toHaveLength(224);
    const bytes = rawTarGz([
      rawEntry('0', fileName, 'x\n', { prefix: directory }),
    ]);
    expect(await unpack(bytes)).toEqual([
      { path: longPath, size: 2, content: 'x\n' },
    ]);
  });

  it('stored through a pax path record', async () => {
    // The record opens with its own length; the header keeps a cut name.
    const record = `234 path=${longPath}\n`;
    expect(record).toHaveLength(234);
    const bytes = rawTarGz([
      rawEntry('x', 'PaxHeaders/file', record),
      rawEntry('0', longPath.slice(0, 100), 'x\n'),
    ]);
    expect(await unpack(bytes)).toEqual([
      { path: longPath, size: 2, content: 'x\n' },
    ]);
  });
});

describe('checkSha256', () => {
  it('sha256 must match case-insensitively', async () => {
    const abc =
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    const abd =
      'a52d159f262b2c6ddb724a61840befc36eb30c88877a4030b65cbe86298449c9';
    await checkSha256(utf8('abc'), abc);
    await checkSha256(utf8('abc'), abc.toUpperCase());
    await expect(checkSha256(utf8('abd'), abc)).rejects.toThrow(abc);
    await expect(checkSha256(utf8('abd'), abc)).rejects.toThrow(abd);
  });
});

describe('download', () => {
  it('an HTTP error is an error', async () => {
    serve(404, null);
    await expect(
      download(ARCHIVE_URL, notAborted, ignoreProgress)
    ).rejects.toThrow('404');
  });

  it('a redirect is an error', async () => {
    // A real server: a stubbed `fetch` would follow no redirect anyway.
    const server = createServer((request, response) => {
      if (request.url === '/moved.zip') {
        response.writeHead(302, { location: '/archive.zip' });
      }
      response.end('PK archive bytes');
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(
        await download(`${origin}/archive.zip`, notAborted, ignoreProgress)
      ).toHaveLength(16);
      await expect(
        download(`${origin}/moved.zip`, notAborted, ignoreProgress)
      ).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it('does not tell the verifier which page asked', async () => {
    const fetchStub = serve(200, utf8('x'));
    await download(ARCHIVE_URL, notAborted, ignoreProgress);
    expect(fetchStub.mock.calls[0][1]?.referrerPolicy).toBe('no-referrer');
  });
});

describe('readSourceArchive', () => {
  it('returns the files when the hash matches', async () => {
    const bytes = await tarGz([['source/a.rs', utf8('x\n')]]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const fetchStub = serve(200, bytes);
    expect(
      await readSourceArchive(
        { url: ARCHIVE_URL, sha256 },
        notAborted,
        ignoreProgress
      )
    ).toEqual([{ path: 'source/a.rs', size: 2, content: 'x\n' }]);
    expect(String(fetchStub.mock.calls[0][0])).toBe(ARCHIVE_URL);
  });

  it('recognises a zip by its content, not by its address', async () => {
    const bytes = zip({ 'source/a.rs': utf8('x\n') });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    serve(200, bytes);
    expect(
      await readSourceArchive(
        { url: ARCHIVE_URL, sha256 },
        notAborted,
        ignoreProgress
      )
    ).toEqual([{ path: 'source/a.rs', size: 2, content: 'x\n' }]);
  });

  it('rejects when the hash does not match', async () => {
    // The archive is sound, so only the hash can make it fail.
    const bytes = await tarGz([['source/a.rs', utf8('x\n')]]);
    const otherSha256 = '0'.repeat(64);
    serve(200, bytes);
    await expect(
      readSourceArchive(
        {
          url: ARCHIVE_URL,
          sha256: otherSha256,
        },
        notAborted,
        ignoreProgress
      )
    ).rejects.toThrow(otherSha256);
  });

  it('reports the download of the archive', async () => {
    const bytes = await tarGz([['source/a.rs', utf8('x\n')]]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const url = await serveInChunks(bytes);
    const reports: DownloadProgress[] = [];
    expect(
      await readSourceArchive({ url, sha256 }, notAborted, (p) =>
        reports.push({ ...p })
      )
    ).toEqual([{ path: 'source/a.rs', size: 2, content: 'x\n' }]);
    expect(reports.length).toBeGreaterThan(1);
    expect(reports.at(-1)).toEqual({
      received: bytes.length,
      total: bytes.length,
    });
  });

  it('an abort in mid-download rejects', async () => {
    const bytes = await tarGz([['source/a.rs', utf8('x\n')]]);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const url = await serveInChunks(bytes);
    const controller = new AbortController();
    let received = 0;
    await expect(
      readSourceArchive({ url, sha256 }, controller.signal, (p) => {
        received = p.received;
        if (received > 0) controller.abort();
      })
    ).rejects.toThrow();
    expect(received).toBeGreaterThan(0);
    expect(received).toBeLessThan(bytes.length);
  });
});
