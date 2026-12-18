import * as fs from 'node:fs';
import { dirname, resolve } from 'node:path';

export function validateCommand(name: string): void {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name) || name.toLowerCase() === 'lsec') {
    throw new Error('Invalid shim command name.');
  }
}

const marker = Buffer.from('#!/bin/sh\n# lsec shim ');

function isWrapper(file: string): boolean {
  // A wrapper can also be reached through a hard link or a previous XDG_DATA_HOME.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const head = Buffer.alloc(marker.length);
    return fs.readSync(fd, head) === head.length && head.equals(marker);
  } finally {
    fs.closeSync(fd);
  }
}

export function findCommand(name: string, shimDir: string, path: string): string | undefined {
  validateCommand(name);
  const shims = fs.existsSync(shimDir) ? fs.realpathSync(shimDir) : shimDir;
  for (const entry of path.split(':')) {
    try {
      const dir = fs.realpathSync(entry || '.');
      if (dir === shims) continue;
      const file = resolve(dir, name);
      if (dirname(fs.realpathSync(file)) === shims || !fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      if (!isWrapper(file)) return file;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    }
  }
}
