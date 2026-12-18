import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { findCommand, validateCommand } from '../src/shim-path.js';

let root: string;
let shims: string;
let bin: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'shim-path-')));
  shims = join(root, 'shims');
  bin = join(root, 'bin');
  fs.mkdirSync(shims);
  fs.mkdirSync(bin);
  fs.writeFileSync(join(shims, 'tool'), '', { mode: 0o755 });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it('skips repeated shims, directory and file aliases and non-executables', () => {
  fs.symlinkSync(shims, join(root, 'alias'));
  fs.symlinkSync(join(shims, 'tool'), join(root, 'tool'));
  const path = [shims, shims, join(root, 'alias'), root, relative(process.cwd(), bin)].join(':');
  expect(findCommand('tool', shims, path)).toBeUndefined();
  fs.writeFileSync(join(bin, 'tool'), '', { mode: 0o600 });
  expect(findCommand('tool', shims, path)).toBeUndefined();
  fs.chmodSync(join(bin, 'tool'), 0o755);
  expect(findCommand('tool', shims, path)).toBe(join(bin, 'tool'));
});

it('does not collapse missing or non-directory components before ..', () => {
  fs.writeFileSync(join(root, 'file'), '');
  fs.writeFileSync(join(bin, 'tool'), '', { mode: 0o755 });
  for (const part of ['missing', 'file']) {
    expect(findCommand('tool', shims, `${root}/${part}/../bin`)).toBeUndefined();
  }
});

it('skips copied wrappers even when the data directory has changed', () => {
  fs.writeFileSync(join(root, 'tool'), '#!/bin/sh\n# lsec shim tool old-owner\n', { mode: 0o755 });
  fs.writeFileSync(join(bin, 'tool'), '', { mode: 0o755 });
  expect(findCommand('tool', shims, root + ':' + bin)).toBe(join(bin, 'tool'));
});

it('preserves the executable symlink name and treats empty PATH entries as cwd', () => {
  fs.symlinkSync('missing', join(root, 'tool'));
  fs.symlinkSync(process.execPath, join(bin, 'tool'));
  const cwd = process.cwd();
  try {
    process.chdir(bin);
    expect(findCommand('tool', shims, root + ':')).toBe(join(bin, 'tool'));
  } finally {
    process.chdir(cwd);
  }
});

it.each(['', '..', '.', '../tool', '-x', 'lsec', 'a b', 'a;id', 'a\n'])('rejects %j', name => {
  expect(() => validateCommand(name)).toThrow();
});
