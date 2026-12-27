import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EnvFileEntry } from './env-file.js';
import { isRecord, RUNTIME_NAME_HINT, validateAssignment } from './shim-store.js';

const FILE_NAME = '.lsec.json';
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;
const UNREADABLE = 'it could not be read; check its permissions and symbolic links';

export interface ProjectConfig {
  path: string;
  entries: EnvFileEntry[];
}

export function escapePath(file: string): string {
  // JSON.stringify leaves DEL, C1, and bidirectional controls as they are.
  return JSON.stringify(file).slice(1, -1)
    .replace(/[\x7f-\x9f\p{Bidi_Control}]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function invalid(file: string, reason: string): Error {
  return new Error(`Cannot use project config "${escapePath(file)}": ${reason}.`);
}

function unavailable(): Error {
  return new Error(`Cannot look for ${FILE_NAME}: the current directory is unavailable.`);
}

function currentDirectory(): string {
  try {
    const directory = process.cwd();
    // A non-UTF-8 name is decoded lossily, so the reported path may not exist
    // or may belong to another directory.
    const reported = fs.statSync(directory, { bigint: true });
    const actual = fs.statSync('.', { bigint: true });
    if (reported.dev !== actual.dev || reported.ino !== actual.ino) throw new Error();
    return directory;
  } catch {
    throw unavailable();
  }
}

function openConfig(file: string, relative: string): number | undefined {
  try {
    return fs.openSync(relative, READ_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && isAbsent(relative)) return undefined;
    throw invalid(file, UNREADABLE);
  }
}

function isAbsent(file: string): boolean {
  try {
    fs.lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function readConfig(file: string, fd: number): Buffer {
  let content: Buffer | undefined;
  try {
    if (fs.fstatSync(fd).isFile()) content = fs.readFileSync(fd);
  } catch {
    throw invalid(file, UNREADABLE);
  } finally {
    fs.closeSync(fd);
  }
  if (!content) throw invalid(file, 'it is not a regular file');
  return content;
}

function parseConfig(file: string, content: Buffer): EnvFileEntry[] {
  let parsed: unknown;
  try {
    if (!isUtf8(content)) throw new Error();
    parsed = JSON.parse(content.toString('utf8'));
  } catch {
    throw invalid(file, 'it is not valid JSON');
  }
  if (!isRecord(parsed) || Object.keys(parsed).join() !== 'env' || !isRecord(parsed.env)) {
    throw invalid(file, 'it must be an object containing only an "env" object');
  }
  try {
    return Object.entries(parsed.env).map(([key, value]) => {
      validateAssignment(key, value);
      if (/[\p{Cc}\p{Bidi_Control}]/u.test(value)) throw new Error();
      return { key, value };
    });
  } catch {
    throw invalid(file, 'every "env" entry must map a variable name ' +
      'to an lsec://namespace/key reference without control characters, ' +
      `and the name must not be ${RUNTIME_NAME_HINT}`);
  }
}

function findConfig(start: string): ProjectConfig | undefined {
  let directory = start;
  // An absolute path could lead to another directory if this one were renamed during the search.
  let relative = FILE_NAME;
  while (true) {
    const file = path.join(directory, FILE_NAME);
    const fd = openConfig(file, relative);
    if (fd !== undefined) return { path: file, entries: parseConfig(file, readConfig(file, fd)) };
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
    relative = `../${relative}`;
  }
}

export function loadProjectConfig(): ProjectConfig | undefined {
  const start = currentDirectory();
  const config = findConfig(start);
  // If the directory moved to another parent, the search may have skipped a nearer file.
  if (currentDirectory() !== start) throw unavailable();
  return config;
}
