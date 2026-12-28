import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreError } from '../src/errors.js';
import { SecretStore } from '../src/secret-store.js';

vi.mock('node:fs', async (importOriginal) => ({ ...await importOriginal<typeof fs>() }));

let root: string;
let configDir: string;
let store: SecretStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsec-symlink-test-'));
  configDir = path.join(root, 'config');
  fs.mkdirSync(configDir);
  store = new SecretStore({ configDir });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function populate() {
  store.set('token', 'global-dummy');
  store.set('token', 'work-dummy', { namespace: 'work' });
}

function moveBehindLink(name: string): string {
  const target = path.join(root, `linked-${name}`);
  fs.renameSync(path.join(configDir, name), target);
  fs.symlinkSync(target, path.join(configDir, name));
  return target;
}

function snapshot() {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf-8' }).sort().map((name) => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return [name, 'link', fs.readlinkSync(file)];
    return [name, stat.mode, stat.isFile() ? fs.readFileSync(file, 'hex') : 'directory'];
  });
}

function captureError(operation: () => unknown): Error {
  try {
    operation();
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected the operation to throw.');
}

function expectRejected(operation: () => unknown, name: string) {
  const before = snapshot();
  const error = captureError(operation);
  expect(error).toBeInstanceOf(StoreError);
  expect(error.message).toContain(path.join(configDir, name));
  expect(error.message).toMatch(/symbolic link/);
  expect(error.message).toMatch(/link target directly/);
  expect(error.message).toMatch(/regular file/);
  expect(error.message).not.toMatch(/Preserve|recovery|dummy/);
  expect(snapshot()).toEqual(before);
}

const dataUpdates: [string, () => unknown][] = [
  ['set', () => store.set('token', 'replacement-dummy')],
  ['set in a new namespace', () => store.set('token', 'replacement-dummy', { namespace: 'new' })],
  ['delete', () => store.delete('token')],
  ['delete of a missing key', () => store.delete('missing')],
  ['deleteNamespace', () => store.deleteNamespace('work')],
  ['deleteNamespace of a missing namespace', () => store.deleteNamespace('missing')],
  ['rotateMasterKey', () => store.rotateMasterKey()],
];

describe('secrets.json is a symbolic link', () => {
  it.each(dataUpdates)('rejects %s without changing any file', (_name, update) => {
    populate();
    moveBehindLink('secrets.json');
    expectRejected(update, 'secrets.json');
  });

  it.each(dataUpdates)('rejects %s through a dangling link without creating a key', (_name, update) => {
    fs.symlinkSync(path.join(root, 'absent'), path.join(configDir, 'secrets.json'));
    expectRejected(update, 'secrets.json');
  });

  it('still reads through the link', () => {
    populate();
    moveBehindLink('secrets.json');
    expect(store.get('token')).toBe('global-dummy');
    expect(store.tryGet('token', { namespace: 'work' })).toBe('work-dummy');
    expect(store.has('token')).toBe(true);
    expect(store.list()).toEqual(['token']);
    expect(store.namespaces()).toEqual(['work']);
  });

  it('reads a dangling link as an empty store', () => {
    fs.symlinkSync(path.join(root, 'absent'), path.join(configDir, 'secrets.json'));
    expect(store.tryGet('token')).toBeUndefined();
    expect(store.list()).toEqual([]);
  });
});

describe('master.key is a symbolic link', () => {
  it('rejects rotateMasterKey without changing any file or creating a backup', () => {
    populate();
    moveBehindLink('master.key');
    expectRejected(() => store.rotateMasterKey(), 'master.key');
    expect(store.get('token')).toBe('global-dummy');
  });

  it('still reads and updates values with the linked key', () => {
    populate();
    const target = moveBehindLink('master.key');
    const key = fs.readFileSync(target);
    store.set('token', 'replacement-dummy');
    expect(store.get('token')).toBe('replacement-dummy');
    expect(store.delete('token')).toBe(true);
    expect(store.deleteNamespace('work')).toBe(true);
    expect(fs.readlinkSync(path.join(configDir, 'master.key'))).toBe(target);
    expect(fs.readFileSync(target)).toEqual(key);
  });

  it.each<[string, () => unknown]>([
    ['get', () => store.get('token')],
    ['tryGet', () => store.tryGet('token')],
    ['set', () => store.set('token', 'replacement-dummy')],
    ['rotateMasterKey', () => store.rotateMasterKey()],
  ])('rejects %s through a dangling link instead of generating a key', (_name, operation) => {
    populate();
    fs.unlinkSync(moveBehindLink('master.key'));
    expectRejected(operation, 'master.key');
  });

  it('rejects the first set through a dangling link without creating either file', () => {
    fs.symlinkSync(path.join(root, 'absent'), path.join(configDir, 'master.key'));
    expectRejected(() => store.set('token', 'replacement-dummy'), 'master.key');
  });
});

it('reports a failed link check as StoreError before writing', () => {
  const cause = Object.assign(new Error('injected lstat failure'), { code: 'EACCES' });
  const lstat = fs.lstatSync;
  const secretsPath = path.join(configDir, 'secrets.json');
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) => {
    if (file === secretsPath) throw cause;
    return lstat(file, options);
  }) as typeof fs.lstatSync);
  const error = captureError(() => store.set('token', 'replacement-dummy'));
  expect(error).toBeInstanceOf(StoreError);
  expect(error.message).toContain(secretsPath);
  expect(error.cause).toBe(cause);
  expect(fs.readdirSync(configDir)).toEqual([]);
});

it('keeps working when the whole config directory is a symbolic link', () => {
  const alias = path.join(root, 'alias');
  fs.symlinkSync(configDir, alias);
  const linked = new SecretStore({ configDir: alias });
  linked.set('token', 'global-dummy');
  linked.set('other', 'other-dummy');
  expect(linked.delete('other')).toBe(true);
  expect(linked.rotateMasterKey()).toBe(1);
  expect(store.get('token')).toBe('global-dummy');
  expect(fs.readlinkSync(alias)).toBe(configDir);
  expect(fs.readdirSync(configDir).sort()).toEqual(['master.key', 'secrets.json']);
});
