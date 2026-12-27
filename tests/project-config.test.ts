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

describe('current directory moved during the search', () => {
  function isConfigIn(directory: string, target: unknown) {
    return path.resolve(String(target)) === path.join(directory, '.lsec.json');
  }

  function expectStopAfterMove(lookedUpIn: string, destination: string) {
    enter(nested);
    for (const method of ['openSync', 'lstatSync', 'statSync'] as const) {
      const original = fs[method] as (...args: unknown[]) => unknown;
      vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
        if (fs.existsSync(nested) && isConfigIn(lookedUpIn, args[0])) fs.renameSync(nested, destination);
        return original(...args);
      }) as never);
    }
    expect(failure()).toBe('Cannot look for .lsec.json: the current directory is unavailable.');
    expect(fs.existsSync(destination)).toBe(true);
  }

  it('stops even if it found a file', () => {
    write(nested, { env: { TOKEN: reference } });
    expectStopAfterMove(nested, path.join(project, 'moved'));
  });

  it('stops instead of skipping the file of a new parent', () => {
    write(root, { env: { TOKEN: reference } });
    write(project, { env: { TOKEN: 'lsec://nearer/token' } });
    expectStopAfterMove(project, path.join(project, 'moved'));
  });

  it('stops when it moved too deep for every parent to be searched', () => {
    write(project, { env: { TOKEN: reference } });
    const deep = path.join(project, ...nested.split(path.sep).fill('deep'));
    fs.mkdirSync(deep, { recursive: true });
    expectStopAfterMove(path.dirname(nested), path.join(deep, 'app'));
  });

  it('never uses a directory that takes its path only while the file is opened', () => {
    write(nested, { env: { TOKEN: reference } });
    const moved = path.join(project, 'moved');
    const replacement = path.join(project, 'replacement');
    fs.mkdirSync(replacement);
    write(replacement, { env: { TOKEN: 'lsec://replacement/token' } });
    enter(nested);
    const open = fs.openSync;
    const openWhileReplaced = vi.fn((...args: Parameters<typeof open>) => {
      fs.renameSync(nested, moved);
      fs.renameSync(replacement, nested);
      try {
        return open(...args);
      } finally {
        fs.renameSync(nested, replacement);
        fs.renameSync(moved, nested);
      }
    });
    vi.spyOn(fs, 'openSync').mockImplementation((...args) =>
      isConfigIn(nested, args[0]) ? openWhileReplaced(...args) : open(...args));
    expect(loadProjectConfig()?.entries).toEqual([{ key: 'TOKEN', value: reference }]);
    expect(openWhileReplaced).toHaveBeenCalled();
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
    ['BUN_BE_BUN', reference],
    ['BUN_OPTIONS', reference],
    ['NODE_OPTIONS', reference],
    ['LD_PRELOAD', reference],
    ['DYLD_INSERT_LIBRARIES', reference],
    ['LOCAL_SECRET_CONFIG_DIR', reference],
    ['HOME', reference],
    ['XDG_DATA_HOME', reference],
    ['GIT_SSH_COMMAND', reference],
    ['BASH_ENV', reference],
    ['ENV', reference],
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
      `Cannot use project config ${JSON.stringify(file)}: every "env" entry must map a variable name ` +
        'to an lsec://namespace/key reference without control characters, and the name must not be PATH ' +
        'or another variable that changes how programs run, such as HOME, NODE_OPTIONS or GIT_*.',
    );
  });

  it('accepts token names that only resemble rejected names', () => {
    write(project, { env: { GITHUB_TOKEN: reference, NODE_AUTH_TOKEN: reference } });
    expect(loadProjectConfig()?.entries.map(({ key }) => key)).toEqual(['GITHUB_TOKEN', 'NODE_AUTH_TOKEN']);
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
