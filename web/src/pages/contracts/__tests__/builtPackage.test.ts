import { describe, expect, it } from 'vitest';

import { builtLibs } from '../builtPackage.js';

import type { SourceFile } from '../sourceArchive.js';

const file = (path: string, content: string | null = 'x\n'): SourceFile => ({
  path,
  size: content?.length ?? 4,
  content,
});

/** A package: its manifest and its `src/lib.rs`. */
const pkg = (folder: string, name: string): SourceFile[] => [
  file(`${folder}Cargo.toml`, `[package]\nname = "${name}"\n`),
  file(`${folder}src/lib.rs`),
];

const paths = (
  files: SourceFile[],
  name: string | null,
  manifestPath: string | null = null
) => builtLibs(files, name, manifestPath).map((f) => f.path);

describe('builtLibs', () => {
  it('finds the package by the name in its manifest, not by its folder', () => {
    const files = [
      // The lock file names every package of the workspace.
      file('Cargo.lock', '[[package]]\nname = "token"\n'),
      ...pkg('a/', 'wrapped-token'),
      ...pkg('b/', 'token'),
    ];
    expect(paths(files, 'token')).toEqual(['b/src/lib.rs']);
  });

  it('reads the manifest as TOML, whatever its spelling', () => {
    const files = [
      file('a/Cargo.toml', "[package]\nname='token' # the contract\n"),
      file('a/src/lib.rs'),
      // The name of a binary, not of the package.
      file(
        'b/Cargo.toml',
        '[package]\nname = "tool"\n[[bin]]\nname = "token"\n'
      ),
      file('b/src/lib.rs'),
    ];
    expect(paths(files, 'token')).toEqual(['a/src/lib.rs']);
  });

  it('follows the path the manifest gives its library', () => {
    const files = [
      file(
        'a/Cargo.toml',
        '[package]\nname = "token"\n[lib]\npath = "./src/token.rs"\n'
      ),
      file('a/src/token.rs'),
    ];
    expect(paths(files, 'token')).toEqual(['a/src/token.rs']);
  });

  it('names every folder that could have been built', () => {
    const files = [...pkg('s/old/', 'token'), ...pkg('s/token/', 'token')];
    expect(paths(files, 'token')).toEqual([
      's/old/src/lib.rs',
      's/token/src/lib.rs',
    ]);
  });

  it.each([['token/Cargo.toml'], ['./token/Cargo.toml'], ['token']])(
    'takes the folder the recipe names: %s',
    (manifestPath) => {
      // The recipe's path starts inside the archive's one top folder.
      const files = [...pkg('s/old/', 'token'), ...pkg('s/token/', 'token')];
      expect(paths(files, 'token', manifestPath)).toEqual([
        's/token/src/lib.rs',
      ]);
    }
  );

  it('reads a manifest that starts with a byte order mark', () => {
    const files = [
      file('a/Cargo.toml', '\uFEFF[package]\nname = "token"\n'),
      file('a/src/lib.rs'),
    ];
    expect(paths(files, 'token')).toEqual(['a/src/lib.rs']);
  });

  it('takes the package at the root when the recipe names no folder', () => {
    const files = [...pkg('', 'token'), ...pkg('backup/', 'token')];
    expect(paths(files, 'token')).toEqual(['src/lib.rs']);
  });

  it('reads an archive whose paths start with "./"', () => {
    const files = [...pkg('./s/old/', 'token'), ...pkg('./s/token/', 'token')];
    expect(paths(files, 'token', 'token/Cargo.toml')).toEqual([
      './s/token/src/lib.rs',
    ]);
  });

  it('without a package name, every package could have been built', () => {
    const files = [...pkg('s/a/', 'a'), ...pkg('s/b/', 'b')];
    expect(paths(files, null)).toEqual(['s/a/src/lib.rs', 's/b/src/lib.rs']);
    expect(paths(files, null, 'b/Cargo.toml')).toEqual(['s/b/src/lib.rs']);
  });

  it('passes over a manifest cargo could not have built', () => {
    const files = [
      file('binary/Cargo.toml', null),
      file('broken/Cargo.toml', '[package'),
      file('no-lib/Cargo.toml', '[package]\nname = "token"\n'),
      ...pkg('token/', 'token'),
    ];
    expect(paths(files, 'token')).toEqual(['token/src/lib.rs']);
    expect(paths(files, 'not-in-the-archive')).toEqual([]);
  });
});
