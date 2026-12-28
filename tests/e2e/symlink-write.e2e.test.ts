import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTmpConfigDir, createTmpConfigDir, runCli } from './helpers.js';

let root: string;
let configDir: string;

beforeEach(() => {
  root = createTmpConfigDir();
  configDir = path.join(root, 'config');
  fs.mkdirSync(configDir);
});

afterEach(() => {
  cleanupTmpConfigDir(root);
});

const SET = ['set', 'token', '--stdin'];
const SET_NS = ['set', 'token', '--ns', 'work', '--stdin'];
const DELETE = ['delete', 'token'];
const DELETE_NS = ['delete-namespace', 'work', '--yes'];
const ROTATE = ['rotate-key', '--yes'];

async function expectSuccess(args: string[], input?: string, dir = configDir): Promise<string> {
  const result = await runCli(args, dir, input);
  expect(result.stderr).not.toContain('symbolic link');
  expect(result.exitCode).toBe(0);
  return result.stdout;
}

async function populate() {
  await expectSuccess(SET, 'global-dummy');
  await expectSuccess(SET_NS, 'work-dummy');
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

async function expectRejected(args: string[], name: string) {
  const before = snapshot();
  const result = await runCli(args, configDir, 'replacement-dummy');
  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(path.join(configDir, name));
  expect(result.stderr).toContain('it is a symbolic link');
  expect(result.stderr).toContain('Manage the link target directly, or replace the link with a regular file.');
  expect(result.stderr).not.toMatch(/dummy|Preserve|recovery/);
  expect(snapshot()).toEqual(before);
}

describe('シンボリックリンクへの書き込み（e2e）', () => {
  it('secrets.json がリンクなら読み取りは動き、書き込みは何も変更せずに失敗する', async () => {
    await populate();
    moveBehindLink('secrets.json');
    for (const args of [SET, SET_NS, DELETE, ['delete', 'missing'], DELETE_NS, ROTATE]) {
      await expectRejected(args, 'secrets.json');
    }
    expect(await expectSuccess(['get', 'token'])).toBe('global-dummy');
    expect(await expectSuccess(['get', 'token', '--ns', 'work'])).toBe('work-dummy');
    expect(await expectSuccess(['list'])).toBe('token\n');
    expect(await expectSuccess(['namespaces'])).toBe('work\n');
  });

  it('secrets.json がリンク切れなら、master.key が無い状態の set は鍵を作らずに失敗する', async () => {
    fs.symlinkSync(path.join(root, 'absent'), path.join(configDir, 'secrets.json'));
    await expectRejected(SET, 'secrets.json');
    expect(fs.readdirSync(configDir)).toEqual(['secrets.json']);
  });

  it('master.key がリンクなら get と set は動き、rotate-key は .bak を作らずに失敗する', async () => {
    await populate();
    const target = moveBehindLink('master.key');
    const key = fs.readFileSync(target);
    await expectRejected(ROTATE, 'master.key');
    await expectSuccess(SET, 'updated-dummy');
    expect(await expectSuccess(['get', 'token'])).toBe('updated-dummy');
    expect(await expectSuccess(['get', 'token', '--ns', 'work'])).toBe('work-dummy');
    expect(fs.readlinkSync(path.join(configDir, 'master.key'))).toBe(target);
    expect(fs.readFileSync(target)).toEqual(key);
    expect(fs.readdirSync(configDir).sort()).toEqual(['master.key', 'secrets.json']);
  });

  it('master.key がリンク切れなら、新しい鍵でリンクを置き換えずに失敗する', async () => {
    await populate();
    fs.unlinkSync(moveBehindLink('master.key'));
    for (const args of [['get', 'token'], SET, ROTATE]) {
      await expectRejected(args, 'master.key');
    }
  });

  it('設定ディレクトリ全体がリンクなら、読み取りも書き込みも動く', async () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(configDir, alias);
    await expectSuccess(SET, 'global-dummy', alias);
    await expectSuccess(SET_NS, 'work-dummy', alias);
    await expectSuccess(ROTATE, undefined, alias);
    await expectSuccess(DELETE_NS, undefined, alias);
    expect(await expectSuccess(['get', 'token'], undefined, alias)).toBe('global-dummy');
    expect(await expectSuccess(['get', 'token'])).toBe('global-dummy');
    expect(fs.readlinkSync(alias)).toBe(configDir);
    expect(fs.readdirSync(configDir).sort()).toEqual(['master.key', 'secrets.json']);
  });
});
