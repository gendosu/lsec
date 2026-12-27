import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShimStore } from '../src/shim-store.js';

vi.mock('node:fs', async (original) => ({ ...await original<typeof fs>() }));

let root: string;
let configDir: string;
let shimDir: string;
let definitions: string;
let store: ShimStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lsec-shim-store-'));
  configDir = path.join(root, 'config');
  shimDir = path.join(root, 'shims');
  definitions = path.join(configDir, 'shims.json');
  store = new ShimStore(configDir, shimDir, ['/some path/lsec']);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('stores only references privately, keeps the last assignment, and replaces a definition', () => {
  expect(store.list()).toEqual({});
  store.add('git', ['TOKEN=lsec://global/first', 'TOKEN=lsec://global/last', '__proto__=lsec://global/proto']);
  expect(fs.statSync(definitions).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(definitions, 'utf8'))).toEqual({
    git: { TOKEN: 'lsec://global/last', ['__proto__']: 'lsec://global/proto' },
  });
  store.add('git', ['REPLACEMENT=lsec://work/credential']);
  expect(store.list()).toEqual({ git: { REPLACEMENT: 'lsec://work/credential' } });
});

it.each([
  'PATH=lsec://global/token',
  'BAD-NAME=lsec://global/token',
  'TOKEN=plain-text-to-omit',
  'TOKEN=lsec://global/malformed/reference-to-omit',
  'TOKEN=lsec://global/nul\0value-to-omit',
  'bare-value-to-omit',
])('rejects invalid assignments without repeating their input or writing files (%s)', (entry) => {
  expect(() => store.add('git', [entry])).toThrow(/^Invalid shim environment assignment\./);
  expect(fs.existsSync(definitions)).toBe(false);
  expect(fs.existsSync(shimDir)).toBe(false);
});

const reservedNames = [
  'BUN_BE_BUN', 'BUN_OPTIONS', 'BUN_', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES', 'LOCAL_SECRET_CONFIG_DIR', 'HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME',
  'GIT_SSH_COMMAND', 'GIT_CONFIG_COUNT', 'BASH_ENV', 'ENV', 'ZDOTDIR', 'SHELLOPTS', 'ELECTRON_RUN_AS_NODE',
];

it.each(['PATH', ...reservedNames])('rejects %s in a new definition without writing files', (name) => {
  expect(() => store.add('git', ['TOKEN=lsec://global/token', `${name}=lsec://private-namespace/private-key`])).toThrow(
    'Invalid shim environment assignment. Expected NAME=lsec://namespace/key, ' +
      'where NAME is not PATH or another variable that changes how programs run, such as HOME, NODE_OPTIONS or GIT_*.',
  );
  expect(fs.existsSync(definitions)).toBe(false);
  expect(fs.existsSync(shimDir)).toBe(false);
});

it.each([
  'GITHUB_TOKEN', 'GH_TOKEN', 'GITLAB_TOKEN', 'NODE_AUTH_TOKEN', 'NODE_ENV', 'BUNDLE_TOKEN', 'MY_GIT_TOKEN', 'LDAP_PASSWORD',
  'HOMEBREW_GITHUB_API_TOKEN', 'APP_ENV', 'ENVIRONMENT', 'MY_PATH', 'PATH_TOKEN', '__proto__',
])('accepts %s, which only resembles a rejected name', (name) => {
  store.add('git', [`${name}=lsec://global/token`]);
  expect(Object.keys(store.list().git)).toEqual([name]);
});

it('keeps existing definitions usable when they contain names rejected for new ones', () => {
  const reference = 'lsec://global/token';
  const legacy = Object.fromEntries(reservedNames.map((name) => [name, reference]));
  fs.mkdirSync(configDir);
  fs.writeFileSync(definitions, JSON.stringify({ legacy, git: { TOKEN: reference } }));
  expect(store.list()).toEqual({ legacy, git: { TOKEN: reference } });
  store.rehash();
  expect(fs.readdirSync(shimDir).sort()).toEqual(['git', 'legacy']);
  store.add('gh', [`TOKEN=${reference}`]);
  expect(store.list().legacy).toEqual(legacy);
  store.remove('legacy');
  expect(Object.keys(store.list()).sort()).toEqual(['gh', 'git']);
  expect(fs.readdirSync(shimDir).sort()).toEqual(['gh', 'git']);
});

it.each(['{invalid-secret', 'null', '{"git":{"TOKEN":"private-value"}}', '{"git":{"PATH":"lsec://global/token"}}', '{"../git":{"TOKEN":"lsec://global/token"}}'])(
  'fails closed on corrupt definitions without changing them (%s)', (raw) => {
    fs.mkdirSync(configDir);
    fs.writeFileSync(definitions, raw);
    expect(() => store.list()).toThrow(/^Invalid shim definitions\./);
    expect(() => store.add('git', ['TOKEN=lsec://global/token'])).toThrow(/^Invalid shim definitions\./);
    expect(fs.readFileSync(definitions, 'utf8')).toBe(raw);
    expect(fs.existsSync(shimDir)).toBe(false);
  },
);

it('uses a private temporary file and publishes an executable wrapper with literal launcher and arguments', () => {
  const launcher = path.join(root, "fake $' launcher");
  const launcherArg = "cli '; $(false)";
  fs.writeFileSync(launcher, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o700 });
  const withLauncher = new ShimStore(configDir, shimDir, [launcher, launcherArg]);
  withLauncher.add('git', ['TOKEN=lsec://global/token']);
  const wrapper = path.join(shimDir, 'git');
  expect(fs.statSync(wrapper).mode & 0o777).toBe(0o755);
  const script = fs.readFileSync(wrapper, 'utf8');
  expect(script).toMatch(/^#!\/bin\/sh\n# lsec shim /);
  expect(script).not.toContain('TOKEN');
  expect(script).not.toContain('lsec://');
  const result = spawnSync(wrapper, ['', '--help', 'with spaces'], { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(result.stdout.split('\n')).toEqual([
    `<${launcherArg}>`, '<shim>', '<exec>', '<git>', '<>', '<--help>', '<with spaces>', '',
  ]);
});

it('clears the Bun variables before starting the launcher, also in a wrapper regenerated from an older one', () => {
  const launcher = path.join(root, 'launcher');
  fs.writeFileSync(launcher, '#!/bin/sh\nprintf "%s|%s" "${BUN_BE_BUN-unset}" "${BUN_OPTIONS-unset}"\n', { mode: 0o700 });
  const withLauncher = new ShimStore(configDir, shimDir, [launcher]);
  withLauncher.add('git', ['TOKEN=lsec://global/token']);
  const wrapper = path.join(shimDir, 'git');
  const run = () => spawnSync(wrapper, { env: { BUN_BE_BUN: '1', BUN_OPTIONS: '--smol' }, encoding: 'utf8' }).stdout;
  expect(run()).toBe('unset|unset');
  const lines = fs.readFileSync(wrapper, 'utf8').split('\n');
  fs.writeFileSync(wrapper, [...lines.slice(0, 2), `exec '${launcher}' "$@"`, ''].join('\n'));
  expect(run()).toBe('1|--smol');
  withLauncher.rehash();
  expect(run()).toBe('unset|unset');
});

it('regenerates wrappers when the launcher moves and preserves unrelated files and links', () => {
  store.add('git', ['TOKEN=lsec://global/token']);
  const wrapper = path.join(shimDir, 'git');
  const foreign = path.join(shimDir, 'foreign');
  const link = path.join(shimDir, 'link');
  fs.writeFileSync(foreign, 'unmanaged');
  fs.symlinkSync(wrapper, link);
  new ShimStore(configDir, shimDir, ['/new location/lsec']).rehash();
  expect(fs.readFileSync(wrapper, 'utf8')).toContain("'/new location/lsec'");
  store.remove('git');
  expect(store.list()).toEqual({});
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(wrapper)).toBe(false);
  expect(fs.readFileSync(foreign, 'utf8')).toBe('unmanaged');
});

it('rejects a publication collision without following the link or updating definitions', () => {
  const target = path.join(root, 'external');
  fs.writeFileSync(target, 'unmanaged');
  fs.mkdirSync(shimDir);
  fs.symlinkSync(target, path.join(shimDir, 'git'));
  expect(() => store.add('git', ['TOKEN=lsec://global/token'])).toThrow(/unmanaged/i);
  expect(fs.readFileSync(target, 'utf8')).toBe('unmanaged');
  expect(fs.lstatSync(path.join(shimDir, 'git')).isSymbolicLink()).toBe(true);
  expect(store.list()).toEqual({});
});

it('leaves other config directories’ wrappers alone in a shared shim directory', () => {
  const other = new ShimStore(path.join(root, 'other-config'), shimDir, ['/other/lsec']);
  other.add('git', ['TOKEN=lsec://global/token']);
  store.rehash();
  expect(() => store.add('git', ['TOKEN=lsec://global/token'])).toThrow(/unmanaged/i);
  expect(fs.readFileSync(path.join(shimDir, 'git'), 'utf8')).toContain("'/other/lsec'");
});

it('keeps committed definitions recoverable when creating or removing a wrapper fails', () => {
  const wrapper = path.join(shimDir, 'git');
  const link = vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('publish failed'); });
  expect(() => store.add('git', ['TOKEN=lsec://global/token'])).toThrow(/publish failed/);
  expect(store.list()).toEqual({ git: { TOKEN: 'lsec://global/token' } });
  expect(fs.readdirSync(shimDir)).toEqual([]);
  link.mockRestore();
  store.rehash();
  expect(fs.existsSync(wrapper)).toBe(true);

  const unlink = fs.unlinkSync;
  const removal = vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
    if (file === wrapper) throw new Error('remove failed');
    unlink(file);
  });
  expect(() => store.remove('git')).toThrow(/remove failed/);
  expect(store.list()).toEqual({});
  expect(fs.existsSync(wrapper)).toBe(true);
  removal.mockRestore();
  store.rehash();
  expect(fs.existsSync(wrapper)).toBe(false);
});

it('holds the store lock across definition writes and wrapper publication', () => {
  const lock = path.join(configDir, '.lsec.lock');
  const rename = fs.renameSync;
  const link = fs.linkSync;
  const unlink = fs.unlinkSync;
  const writing = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    expect(fs.statSync(lock).isDirectory()).toBe(true);
    rename(from, to);
  });
  vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
    expect(fs.statSync(lock).isDirectory()).toBe(true);
    expect(fs.statSync(from).mode & 0o777).toBe(0o755);
    link(from, to);
  });
  vi.spyOn(fs, 'unlinkSync').mockImplementation((file) => {
    expect(fs.statSync(lock).isDirectory()).toBe(true);
    unlink(file);
  });
  store.add('git', ['TOKEN=lsec://global/token']);
  store.rehash();
  store.remove('git');
  expect(writing).toHaveBeenCalledTimes(3);
  expect(fs.existsSync(lock)).toBe(false);
});
