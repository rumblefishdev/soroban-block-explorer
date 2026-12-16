import { parse } from 'smol-toml';

import type { SourceFile } from './sourceArchive.js';

/** The part of a Cargo.toml that says what the package is. */
type Manifest = { package?: { name?: string }; lib?: { path?: string } };

/**
 * The library files the verifier can have built: one when the build recipe
 * and the archive settle it. Several when folders hold a package of the same
 * name (an old copy, say), because the verifier does not publish which of
 * them it built. None when the archive does not hold the package.
 */
export function builtLibs(
  files: SourceFile[],
  packageName: string | null | undefined,
  manifestPath: string | null | undefined
): SourceFile[] {
  const byPath = new Map<string, SourceFile>();
  for (const file of files) byPath.set(normalPath(file.path), file);

  // The verifier starts inside the archive's one top folder, when it has one.
  const tops = new Set<string>();
  for (const path of byPath.keys()) {
    tops.add(path.includes('/') ? path.slice(0, path.indexOf('/')) : '');
  }
  const root = tops.size === 1 ? [...tops][0] : '';
  let recipeManifest = normalPath(`${root}/${manifestPath ?? ''}`);
  if (!recipeManifest.endsWith('Cargo.toml')) {
    recipeManifest = normalPath(`${recipeManifest}/Cargo.toml`);
  }

  const libs: SourceFile[] = [];
  for (const [path, file] of byPath) {
    if (path !== 'Cargo.toml' && !path.endsWith('/Cargo.toml')) continue;
    const manifest = readManifest(file);
    const name = manifest?.package?.name;
    if (name == null) continue;
    if (packageName != null && name !== packageName) continue;
    const folder = path.slice(0, -'Cargo.toml'.length);
    const libPath = manifest?.lib?.path ?? 'src/lib.rs';
    const lib = byPath.get(normalPath(`${folder}/${libPath}`));
    // Cargo cannot build a library whose file is missing.
    if (lib == null) continue;
    // A workspace cannot hold two packages of one name, so the manifest the
    // recipe names is the one that was built.
    if (path === recipeManifest) return [lib];
    libs.push(lib);
  }
  return libs;
}

/** `null` for a manifest that cannot be read as TOML. */
function readManifest(file: SourceFile): Manifest | null {
  if (file.content == null) return null;
  try {
    // Cargo accepts a leading byte order mark, the TOML reader does not.
    return parse(file.content.replace(/^\uFEFF/, '')) as Manifest;
  } catch {
    return null;
  }
}

/** The path without empty, `.` and `..` parts. */
function normalPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '' && part !== '.') parts.push(part);
  }
  return parts.join('/');
}
