import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadProjectConfig } from '../src/project-config.js';

vi.mock('node:fs', async (original) => ({ ...await original<typeof fs>() }));

const reference = 'lsec://work/token';
const initialDirectory = process.cwd();
let root: string;
let project: string;
let nested: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsec-project-config-')));
  project = path.join(root, 'project');
  nested = path.join(project, 'packages/app');
  fs.mkdirSync(nested, { recursive: true });
  enter(project);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(initialDirectory);
  fs.rmSync(root, { recursive: true, force: true });
});

function enter(directory: string) {
  process.chdir(directory);
}

function write(directory: string, content: unknown): string {
  const file = path.join(directory, '.lsec.json');
  const raw = typeof content === 'string' || Buffer.isBuffer(content);
  fs.writeFileSync(file, raw ? content : JSON.stringify(content));
  return file;
}

function failure(): string {
  try {
    loadProjectConfig();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('Expected loading to fail.');
}

describe('search', () => {
  it('returns undefined when no directory up to the root has the file', () => {
    enter('/usr/bin');
    expect(loadProjectConfig()).toBeUndefined();
  });

  it('finds the file in a parent and returns its path and entries in order', () => {
    const file = write(project, { env: { TOKEN: reference, OTHER: 'lsec://global/other' } });
    enter(nested);
    expect(loadProjectConfig()).toEqual({
      path: file,
      entries: [{ key: 'TOKEN', value: reference }, { key: 'OTHER', value: 'lsec://global/other' }],
    });
  });

  it('uses only the nearest file without merging its parents', () => {
    write(project, { env: { TOKEN: reference, PARENT_ONLY: reference } });
    const file = write(nested, { env: { TOKEN: 'lsec://nested/token' } });
    enter(nested);
    expect(loadProjectConfig()).toEqual({ path: file, entries: [{ key: 'TOKEN', value: 'lsec://nested/token' }] });
  });

  it('stops at an empty env instead of using a parent', () => {
    write(project, { env: { TOKEN: reference } });
    const file = write(nested, { env: {} });
    enter(nested);
    expect(loadProjectConfig()).toEqual({ path: file, entries: [] });
  });

  it('follows a valid symbolic link', () => {
    const target = path.join(root, 'shared.json');
    fs.writeFileSync(target, JSON.stringify({ env: { TOKEN: reference } }));
    const file = path.join(project, '.lsec.json');
    fs.symlinkSync(target, file);
    expect(loadProjectConfig()).toEqual({ path: file, entries: [{ key: 'TOKEN', value: reference }] });
  });

  it.each([
    ['a dangling symbolic link', (file: string) => fs.symlinkSync('missing.json', file), 'could not be read'],
    ['a symbolic link loop', (file: string) => fs.symlinkSync('.lsec.json', file), 'could not be read'],
    ['a directory', (file: string) => fs.mkdirSync(file), 'not a regular file'],
    ['a FIFO', (file: string) => expect(spawnSync('mkfifo', [file]).status).toBe(0), 'not a regular file'],
  ])('rejects %s without using a parent', (_label, create, reason) => {
    write(project, { env: { TOKEN: reference } });
    const file = path.join(nested, '.lsec.json');
    create(file);
    enter(nested);
    const message = failure();
    expect(message).toContain(JSON.stringify(file));
    expect(message).toContain(reason);
  });

  it.skipIf(process.getuid?.() === 0)('rejects an unreadable file without using a parent', () => {
    write(project, { env: { TOKEN: reference } });
    const file = write(nested, { env: {} });
    fs.chmodSync(file, 0);
    enter(nested);
    expect(failure()).toContain(`${JSON.stringify(file)}: it could not be read`);
  });

  it.skipIf(process.getuid?.() === 0)('rejects a directory where existence cannot be checked', () => {
    write(project, { env: { TOKEN: reference } });
    enter(nested);
    fs.chmodSync(nested, 0);
    try {
      expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
    } finally {
      fs.chmodSync(nested, 0o700);
    }
  });

  it('rejects an unavailable current directory', () => {
    vi.spyOn(process, 'cwd').mockImplementation(() => {
      throw Object.assign(new Error('detail-to-omit'), { code: 'ENOENT' });
    });
    expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
  });

  it('rejects a current directory whose reported path does not exist, without using a parent', () => {
    write(project, { env: { TOKEN: reference } });
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(project, 'removed'));
    expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
  });

  it('rejects a current directory whose reported path is another directory, without using its file', () => {
    write(nested, { env: { TOKEN: reference } });
    vi.spyOn(process, 'cwd').mockReturnValue(nested);
    expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
  });
});

describe('current directory renamed after it is checked', () => {
  function renameAfterCheck(replacement?: unknown, destination = path.join(project, 'packages/moved')) {
    const stat = fs.statSync;
    let checked = false;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: fs.StatSyncOptions) => {
      const result = stat(target, options);
      if (target === '.' && !checked) {
        checked = true;
        fs.renameSync(nested, destination);
        if (replacement) {
          fs.mkdirSync(nested);
          write(nested, replacement);
        }
      }
      return result;
    }) as typeof fs.statSync);
  }

  it.each([
    ['missing', undefined],
    ['another directory', { env: { TOKEN: 'lsec://replacement/token' } }],
  ])('uses the file in the actual directory when the old path is %s', (_label, replacement) => {
    write(project, { env: { TOKEN: 'lsec://parent/token' } });
    write(nested, { env: { TOKEN: reference } });
    enter(nested);
    renameAfterCheck(replacement);
    expect(loadProjectConfig()?.entries).toEqual([{ key: 'TOKEN', value: reference }]);
  });

  it('continues with the actual parents', () => {
    write(project, { env: { TOKEN: reference } });
    enter(nested);
    renameAfterCheck({ env: { TOKEN: 'lsec://replacement/token' } });
    expect(loadProjectConfig()?.entries).toEqual([{ key: 'TOKEN', value: reference }]);
  });

  it('stops when the directory moved too deep for every parent to be searched', () => {
    write(project, { env: { TOKEN: reference } });
    enter(nested);
    const deep = path.join(project, ...nested.split(path.sep).fill('deep'));
    fs.mkdirSync(deep, { recursive: true });
    renameAfterCheck(undefined, path.join(deep, 'app'));
    expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
  });
});

describe('validation', () => {
  it('keeps a variable named __proto__', () => {
    write(project, `{"env":{"__proto__":"${reference}"}}`);
    expect(loadProjectConfig()?.entries).toEqual([{ key: '__proto__', value: reference }]);
  });

  it.each(['', '{private-value', '{"env":{"TOKEN":"private-value"', 'private-value'])(
    'rejects invalid JSON without repeating it (%j)', (content) => {
      const file = write(project, content);
      expect(failure()).toBe(`Cannot use project config ${JSON.stringify(file)}: it is not valid JSON.`);
    },
  );

  it('rejects a reference containing invalid UTF-8 instead of replacing the bytes', () => {
    const file = write(project, Buffer.from('{"env":{"TOKEN":"lsec://work/private-\xff"}}', 'latin1'));
    expect(failure()).toBe(`Cannot use project config ${JSON.stringify(file)}: it is not valid JSON.`);
  });

  it('accepts a reference containing characters outside ASCII', () => {
    write(project, { env: { TOKEN: 'lsec://仕事/トークン' } });
    expect(loadProjectConfig()?.entries).toEqual([{ key: 'TOKEN', value: 'lsec://仕事/トークン' }]);
  });

  it.each([
    'null', '[]', '"private-value"', '{}', '{"env":null}', '{"env":[]}', '{"env":"private-value"}',
    '{"env":{},"private-value":1}', '{"__proto__":{"env":{}}}',
  ])('rejects any shape other than one env object (%s)', (content) => {
    const file = write(project, content);
    expect(failure()).toBe(
      `Cannot use project config ${JSON.stringify(file)}: it must be an object containing only an "env" object.`,
    );
  });

  it.each([
    ['PATH', reference],
    ['BAD-private-value', reference],
    ['', reference],
    ['TOKEN', 'private-value'],
    ['TOKEN', ''],
    ['TOKEN', 1],
    ['TOKEN', null],
    ['TOKEN', 'lsec://private-value'],
    ['TOKEN', 'lsec://work/token/private-value'],
    ['TOKEN', 'lsec://work/private-value\0'],
    ['TOKEN', 'lsec://work/private-value\x1b[31m'],
    ['TOKEN', 'lsec://private-value\x07/token'],
    ['TOKEN', 'lsec://work/private-value\x7f'],
    ['TOKEN', 'lsec://work/private-value\x9b'],
    ['TOKEN', 'lsec://work/private-value\u202e'],
  ])('rejects the entry %j: %j anywhere in the file without repeating it', (key, value) => {
    const file = write(project, { env: { VALID: reference, [key]: value, LAST: reference } });
    expect(failure()).toBe(
      `Cannot use project config ${JSON.stringify(file)}: every "env" entry must map a variable name other than PATH ` +
        'to an lsec://namespace/key reference without control characters.',
    );
  });

  it('escapes every control character of the path in errors', () => {
    const directory = path.join(root, 'esc\x1b[31m\n\x7f\u009b\u202e');
    fs.mkdirSync(directory);
    write(directory, 'null');
    enter(directory);
    const message = failure();
    expect(message).not.toMatch(/[\p{Cc}\p{Bidi_Control}]/u);
    expect(message).toContain('esc\\u001b[31m\\n\\u007f\\u009b\\u202e/.lsec.json"');
  });
});
