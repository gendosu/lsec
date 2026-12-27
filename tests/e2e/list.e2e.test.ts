import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTmpConfigDir, createTmpConfigDir, runCli, runCliInPty } from './helpers.js';

let root: string;
let configDir: string;
let project: string;
let file: string;

beforeEach(async () => {
  root = realpathSync(createTmpConfigDir());
  configDir = join(root, 'config');
  project = join(root, 'project');
  file = join(project, '.lsec.json');
  mkdirSync(join(project, 'sub'), { recursive: true });
  for (const args of [['global_key'], ['work_key', '--ns', 'work'], ['literal_key', '--ns', 'global']]) {
    expect((await runCli(['set', ...args, '--stdin'], configDir, 'dummy-value')).exitCode).toBe(0);
  }
});

afterEach(() => cleanupTmpConfigDir(root));

function writeProject(content: unknown) {
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

const allKeys = 'global:\n  global_key\nwork:\n  work_key\nglobal:\n  literal_key\n';
const mixed = { env: { WORK: 'lsec://work/missing', SHARED: 'lsec://global/global_key' } };

async function listInTerminal(args: string[] = [], expected = '_key', cwd = join(project, 'sub')) {
  const result = await runCliInPty(['list', ...args], configDir, expected, '', cwd);
  return { stdout: result.stdout.replaceAll('\r\n', '\n'), stderr: result.stderr, exitCode: result.exitCode };
}

describe('list の .lsec.json 表示 (e2e)', () => {
  it('端末ではキー一覧の前にパスと全項目を表示し、参照先が未登録でも成功する', async () => {
    writeProject(mixed);
    expect(await listInTerminal()).toEqual({
      exitCode: 0,
      stderr: '',
      stdout: `project (${file}):\n  WORK -> lsec://work/missing\n  SHARED -> lsec://global/global_key\nglobal:\n  global_key\n`,
    });
  });

  it('--all でも全項目を表示し、名前空間の節は従来どおり出す', async () => {
    writeProject(mixed);
    expect(await listInTerminal(['--all'])).toEqual({
      exitCode: 0,
      stderr: '',
      stdout: `project (${file}):\n  WORK -> lsec://work/missing\n  SHARED -> lsec://global/global_key\n${allKeys}`,
    });
  });

  it('--ns では、その名前空間を参照する項目だけを表示する', async () => {
    writeProject(mixed);
    expect((await listInTerminal(['--ns', 'work'])).stdout)
      .toBe(`project (${file}):\n  WORK -> lsec://work/missing\nwork:\n  work_key\n`);
  });

  it('キーのない名前空間は見出しを出さない', async () => {
    writeProject({ env: { TOKEN: 'lsec://empty/token' } });
    expect((await listInTerminal(['--ns', 'empty'], 'lsec://empty/token')).stdout)
      .toBe(`project (${file}):\n  TOKEN -> lsec://empty/token\n`);
  });

  it.each([
    ['ファイルなし', undefined, [], 'global_key\n'],
    ['ファイルなしと --all', undefined, ['--all'], allKeys],
    ['空の env', { env: {} }, [], 'global_key\n'],
    ['--ns に一致なし', { env: { SHARED: 'lsec://global/global_key' } }, ['--ns', 'work'], 'work_key\n'],
    ['--ns global', { env: { SHARED: 'lsec://global/global_key' } }, ['--ns', 'global'], 'literal_key\n'],
    ['--refs', mixed, ['--refs'], 'lsec://global/global_key\n'],
    ['--ns --refs', mixed, ['--ns', 'work', '--refs'], 'lsec://work/work_key\n'],
    ['不正なファイルと --refs', 'private-value', ['--refs'], 'lsec://global/global_key\n'],
  ])('%s なら端末でも従来の表示にする', async (_label, content, args, stdout) => {
    if (content !== undefined) writeProject(content);
    const cwd = content === undefined ? '/' : undefined;
    expect(await listInTerminal(args, '_key', cwd)).toEqual({ exitCode: 0, stdout, stderr: '' });
  });

  it.each([
    [[], 'global_key\n'],
    [['--ns', 'work'], 'work_key\n'],
    [['--all'], allKeys],
    [['--refs'], 'lsec://global/global_key\n'],
  ])('パイプ時は設定が有効でも不正でも従来の出力にする (%j)', async (args, stdout) => {
    for (const content of [mixed, 'private-value']) {
      writeProject(content);
      expect(await runCli(['list', ...args], configDir, undefined, undefined, project))
        .toEqual({ exitCode: 0, stdout, stderr: '' });
    }
  });

  it.each([
    ['不正な JSON', () => writeProject('{"env":{"TOKEN":"private-value"')],
    ['平文', () => writeProject({ env: { TOKEN: 'private-value' } })],
    ['リンク切れ', () => symlinkSync('missing.json', file)],
    ['FIFO', () => expect(spawnSync('mkfifo', [file]).status).toBe(0)],
  ])('%s は値を出さずに警告し、キー一覧は従来どおり表示する', async (_label, create) => {
    create();
    const result = await listInTerminal();
    expect(result).toMatchObject({ exitCode: 0, stdout: 'global_key\n' });
    expect(result.stderr).toMatch(/^Warning: [^\n]+\n$/);
    expect(result.stderr).toContain(JSON.stringify(file));
    expect(result.stderr).not.toContain('private-value');
  });

  it('パスの制御文字をエスケープする', async () => {
    const directory = join(root, 'esc\x1b[31m\n\x7f');
    mkdirSync(directory);
    writeFileSync(join(directory, '.lsec.json'), JSON.stringify(mixed));
    const result = await listInTerminal([], '_key', directory);
    expect(result.stdout.split('\n')[0]).toBe(`project (${root}/esc\\u001b[31m\\n\\u007f/.lsec.json):`);
  });
});
