import * as fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export function validateCommand(name: string): void {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name) || name.toLowerCase() === 'lsec') {
    throw new Error('Invalid shim command name.');
  }
}

export const WRAPPER_PREFIX = '#!/bin/sh\n# lsec shim ';
const marker = Buffer.from(WRAPPER_PREFIX);

function isWrapper(file: string): boolean {
  // A wrapper can also be reached through a hard link or a previous XDG_DATA_HOME.
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') return false;
    throw error;
  }
  try {
    const head = Buffer.alloc(marker.length);
    return fs.readSync(fd, head) === head.length && head.equals(marker);
  } finally {
    fs.closeSync(fd);
  }
}

function resolvePathEntry(entry: string): string | undefined {
  // Let the OS check traversal before normalization can erase an inaccessible component.
  if (!fs.statSync(entry || '.').isDirectory()) return undefined;
  // Bun normalizes '..' before following symlinks even in realpathSync.native.
  let dir = entry.startsWith('/') ? '/' : process.cwd();
  for (const part of entry.split('/')) {
    dir = part === '..' ? dirname(fs.realpathSync.native(dir)) : join(dir, part);
  }
  return fs.realpathSync.native(dir);
}

export function findCommand(name: string, shimDir: string, path: string): string | undefined {
  validateCommand(name);
  const shims = fs.existsSync(shimDir) ? fs.realpathSync.native(shimDir) : shimDir;
  for (const entry of path.split(':')) {
    try {
      const dir = resolvePathEntry(entry);
      if (!dir || dir === shims) continue;
      const file = resolve(dir, name);
      if (dirname(fs.realpathSync.native(file)) === shims || !fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      if (!isWrapper(file)) return file;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
  }
}
