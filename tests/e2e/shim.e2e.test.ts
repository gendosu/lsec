import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTmpConfigDir, createTmpConfigDir, runCli } from './helpers.js';

const name = 'shim-demo';
const reference = 'lsec://global/token';
const secret = 'DUMMY_SHIM_SECRET';

let root: string;
let configDir: string;
let binDir: string;
let shimDir: string;
let env: Record<string, string>;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

beforeEach(() => {
  root = realpathSync(createTmpConfigDir());
  configDir = join(root, 'config');
  binDir = join(root, 'bin');
  const home = join(root, 'home');
  const dataDir = join(root, "data with 'quotes'");
  shimDir = join(dataDir, 'lsec', 'shims');
  env = {
    HOME: home,
    XDG_DATA_HOME: dataDir,
    LOCAL_SECRET_CONFIG_DIR: configDir,
    PATH: `${shimDir}:${binDir}`,
    TOKEN: 'parent-token',
  };
  mkdirSync(home);
  mkdirSync(binDir);
});

afterEach(() => cleanupTmpConfigDir(root));

function cli(args: string[], input?: string) {
  return runCli(args, configDir, input, env);
}

function add(command = name, envValue = `TOKEN=${reference}`) {
  return cli(['shim', 'add', command, '--env', envValue]);
}

function writeCommand(command: string, script: string) {
  const file = join(binDir, command);
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

function startAndWait(command: string, args: string[] = [], input?: string, extraEnv = env) {
  const result = spawnSync(command, args, { cwd: root, env: extraEnv, encoding: 'utf8', input, timeout: 5000, killSignal: 'SIGKILL' });
  if (result.error) throw result.error;
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe.skipIf(process.platform === 'win32')('shim (e2e)', () => {
  it('PATH のリンク先から .. をたどり、シェルと同じ本体だけに秘密を渡す', async () => {
    mkdirSync(join(root, 'target/sub'), { recursive: true });
    mkdirSync(join(root, 'target/bin'));
    symlinkSync('target/sub', join(root, 'link'));
    const body = join(root, 'target/bin', name);
    writeFileSync(body, '#!/bin/sh\nprintf "target:%s" "$TOKEN"\n', { mode: 0o755 });
    writeCommand(name, 'printf wrong');
    const path = `${root}/link/../bin`;
    expect(startAndWait('/bin/sh', ['-c', name], undefined, { ...env, PATH: path }).stdout).toBe('target:parent-token');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);
    env.PATH = `${shimDir}:${path}`;
    expect((await cli(['shim', 'which', name])).stdout).toBe(`${body}\n`);
    expect(startAndWait(name).stdout).toBe(`target:${secret}`);
  });

  it('探索権限のないディレクトリを .. で通る候補はシェルと同様に飛ばす', async () => {
    const blocked = join(root, 'target/sub');
    mkdirSync(blocked, { recursive: true });
    symlinkSync('target/sub', join(root, 'link'));
    const first = join(root, 'target', name);
    writeFileSync(first, '#!/bin/sh\nprintf "first:%s" "$TOKEN"\n', { mode: 0o755 });
    const fallback = writeCommand(name, 'printf "fallback:%s" "$TOKEN"');
    const path = `${root}/link/..:${binDir}`;
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);
    chmodSync(blocked, 0o600);
    try {
      const shell = startAndWait('/bin/sh', ['-c', name], undefined, { ...env, PATH: path });
      // Privileged users may traverse directories without the search bit.
      const privileged = process.getuid?.() === 0 && shell.stdout === 'first:parent-token';
      const expected = privileged ? 'first' : 'fallback';
      expect(shell.stdout).toBe(`${expected}:parent-token`);
      env.PATH = `${shimDir}:${path}`;
      expect((await cli(['shim', 'which', name])).stdout).toBe(`${privileged ? first : fallback}\n`);
      expect(startAndWait(name).stdout).toBe(`${expected}:${secret}`);
    } finally {
      chmodSync(blocked, 0o700);
    }
  });

  it('作業ディレクトリの .env にある参照を暗黙に注入しない', async () => {
    writeCommand(name, 'printf "%s|%s" "$TOKEN" "${OTHER-unset}"');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await cli(['set', 'other', '--stdin'], 'OTHER_DUMMY')).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);
    writeFileSync(join(root, '.env'), 'OTHER=lsec://global/other\n');
    expect(startAndWait(name)).toEqual({ exitCode: 0, stdout: `${secret}|unset`, stderr: '' });
  });

  it.each(['unset PATH', 'PATH='])('init は %s でも作業ディレクトリを探索先に加えない', async setup => {
    writeFileSync(join(root, name), '#!/bin/sh\nprintf wrong\n', { mode: 0o755 });
    expect((await add()).exitCode).toBe(0);
    const init = await cli(['shim', 'init']);
    expect(init.exitCode).toBe(0);
    const script = `${setup}\n${init.stdout}\nprintf '%s' "$PATH"\nexec ${name}`;
    expect(startAndWait('/bin/sh', ['-c', script])).toMatchObject({ stdout: shimDir, exitCode: 127 });
  });

  it('作業ディレクトリの bunfig.toml にある preload を実行しない', async () => {
    writeCommand(name, 'printf "%s" "$TOKEN"');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);
    writeFileSync(join(root, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
    writeFileSync(join(root, 'preload.ts'), 'console.error("PRELOAD EXECUTED");\n');
    expect(startAndWait(name)).toEqual({ exitCode: 0, stdout: secret, stderr: '' });
  });

  it('add/list/which/init/rehash/remove と登録の置換が動作する', async () => {
    const body = writeCommand(name, 'printf "%s" "$TOKEN"');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);

    const wrapper = join(shimDir, name);
    const definitions = join(configDir, 'shims.json');
    const originalWrapper = readFileSync(wrapper, 'utf8');
    expect(statSync(wrapper).mode & 0o777).toBe(0o755);
    expect(statSync(definitions).mode & 0o777).toBe(0o600);
    expect(originalWrapper).not.toContain(reference);
    expect(originalWrapper + readFileSync(definitions, 'utf8')).not.toContain(secret);

    const list = await cli(['shim', 'list']);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain(name);
    expect(list.stdout).toContain(reference);
    expect(list.stdout + list.stderr).not.toContain(secret);
    expect(await cli(['shim', 'which', name])).toEqual({ exitCode: 0, stdout: `${body}\n`, stderr: '' });

    const init = await cli(['shim', 'init']);
    expect(init.exitCode).toBe(0);
    expect(init.stdout.trim()).toMatch(/^export PATH=[^\n]+$/);
    const shell = startAndWait('/bin/sh', ['-c', `${init.stdout}\nexec ${name}`], undefined, { ...env, PATH: binDir });
    expect(shell).toEqual({ exitCode: 0, stdout: secret, stderr: '' });

    unlinkSync(wrapper);
    expect((await cli(['shim', 'rehash'])).exitCode).toBe(0);
    expect(readFileSync(wrapper, 'utf8')).toBe(originalWrapper);

    const replacementReference = 'lsec://global/replacement';
    expect((await cli(['set', 'replacement', '--stdin'], 'UPDATED_DUMMY')).exitCode).toBe(0);
    expect((await add(name, `TOKEN=${replacementReference}`)).exitCode).toBe(0);
    const updatedList = await cli(['shim', 'list']);
    expect(updatedList.stdout).toContain(replacementReference);
    expect(updatedList.stdout).not.toContain(reference);
    expect(startAndWait(name).stdout).toBe('UPDATED_DUMMY');

    expect((await cli(['shim', 'remove', name])).exitCode).toBe(0);
    expect(existsSync(wrapper)).toBe(false);
    expect((await cli(['shim', 'list'])).stdout).not.toContain(name);
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(wrapper, originalWrapper, { mode: 0o755 });
    expect(startAndWait(name)).toMatchObject({ exitCode: 1, stdout: '' });
  });

  it('空引数、--help、空白、標準入出力と終了値を子へ透過する', async () => {
    writeCommand(name, `exec ${shellQuote(process.execPath)} -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      console.log(JSON.stringify({ args: process.argv.slice(1), input, token: process.env.TOKEN, path: process.env.PATH }));
      console.error("child stderr");
      process.exitCode = 37;
    ' -- "$@"`);
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);

    const args = ['--env-file', 'missing.env', '', '--help', 'with spaces', '$(literal)'];
    const result = startAndWait(name, args, 'stdin\n');
    expect(result.exitCode).toBe(37);
    expect(result.stderr).toBe('child stderr\n');
    expect(JSON.parse(result.stdout)).toEqual({ args, input: 'stdin\n', token: secret, path: env.PATH });
  });

  it('本体がなければ 127、秘密の解決に失敗すれば 1 で停止する', async () => {
    expect((await add()).exitCode).toBe(0);
    expect(await cli(['shim', 'which', name])).toMatchObject({ exitCode: 127, stdout: '' });
    expect(startAndWait(name)).toMatchObject({ exitCode: 127, stdout: '' });

    writeCommand(name, 'printf "started"');
    expect((await cli(['shim', 'which', name])).exitCode).toBe(0);
    const failed = startAndWait(name);
    expect(failed).toMatchObject({ exitCode: 1, stdout: '' });
    expect(failed.stderr).toContain('TOKEN');
    expect(failed.stderr).not.toContain(env.TOKEN);

    const rejected = await add(name, `TOKEN=${secret}`);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stdout + rejected.stderr).not.toContain(secret);
    expect((await cli(['shim', 'list'])).stdout).toContain(reference);
  });

  it('並行して登録した定義とラッパーがすべて残る', async () => {
    const commands = ['shim-first', 'shim-second', 'shim-third'];
    const results = await Promise.all(commands.map((command) => add(command)));
    for (const result of results) expect(result).toMatchObject({ exitCode: 0, stderr: '' });

    const listed = await cli(['shim', 'list']);
    expect(listed.exitCode).toBe(0);
    for (const command of commands) {
      expect(listed.stdout).toContain(command);
      expect(statSync(join(shimDir, command)).mode & 0o777).toBe(0o755);
    }
  });

  it('複数の --env を注入し、同じ変数名では最後の参照を解決する', async () => {
    writeCommand(name, 'printf "%s|%s" "$TOKEN" "$NEXT_TOKEN"');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await cli(['set', 'next_token', '--stdin'], 'NEXT_DUMMY')).exitCode).toBe(0);

    const added = await cli([
      'shim', 'add', name,
      '--env', 'TOKEN=lsec://global/missing',
      '--env', 'NEXT_TOKEN=lsec://global/next_token',
      '--env', `TOKEN=${reference}`,
    ]);
    expect(added).toMatchObject({ exitCode: 0, stderr: '' });
    expect(startAndWait(name)).toEqual({ exitCode: 0, stdout: `${secret}|NEXT_DUMMY`, stderr: '' });
  });

  it('本体から別の shim を名前で起動できる', async () => {
    const other = 'shim-next';
    writeCommand(name, `exec ${other} "$@"`);
    writeCommand(other, 'printf "%s|%s|%s" "$TOKEN" "$NEXT_TOKEN" "$1"');
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await cli(['set', 'next_token', '--stdin'], 'NEXT_DUMMY')).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);
    expect((await add(other, 'NEXT_TOKEN=lsec://global/next_token')).exitCode).toBe(0);

    expect(startAndWait(name, ['with spaces'])).toEqual({
      exitCode: 0, stdout: `${secret}|NEXT_DUMMY|with spaces`, stderr: '',
    });
  });

  it('ラッパーの PID に送った SIGTERM を本体へ転送する', async () => {
    writeCommand(name, `exec ${shellQuote(process.execPath)} -e '
      process.on("SIGTERM", () => process.exit(37));
      console.log("READY");
      setInterval(() => {}, 1000);
    '`);
    expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
    expect((await add()).exitCode).toBe(0);

    const child = spawn(name, { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timeout = setTimeout(() => {
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }, 5000);
    try {
      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          if (stdout === 'READY\n') child.kill('SIGTERM');
        });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
      });
      expect(stdout).toBe('READY\n');
      expect(result).toEqual({ code: 37, signal: null });
    } finally {
      clearTimeout(timeout);
    }
  });
});
