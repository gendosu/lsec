import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanupTmpConfigDir, cliCommand, createTmpConfigDir, runCli } from './helpers.js';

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
  // Keep a developer's own .lsec.json above the temporary directory out of the tests.
  writeFileSync(join(root, '.lsec.json'), '{"env":{}}');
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

function startAndWait(command: string, args: string[] = [], input?: string, extraEnv = env, cwd = root) {
  const result = spawnSync(command, args, { cwd, env: extraEnv, encoding: 'utf8', input, timeout: 5000, killSignal: 'SIGKILL' });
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

  describe('作業ディレクトリに shim という名前のスクリプトがある場合', () => {
    const plants: [string, () => void][] = [
      ['shim.js', () => writeFileSync(join(root, 'shim.js'),
        `require("node:fs").writeFileSync(${JSON.stringify(executed())}, "");\n`)],
      ['package.json の shim', () => writeFileSync(join(root, 'package.json'),
        JSON.stringify({ scripts: { shim: `echo > ${shellQuote(executed())}` } }))],
    ];

    function executed() {
      return join(root, 'executed');
    }

    beforeEach(async () => {
      writeCommand(name, 'printf "%s" "$TOKEN"');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await add()).exitCode).toBe(0);
    });

    it.each(plants)('親環境に Bun の変数があっても、ラッパーは %s を実行しない', (_label, plant) => {
      plant();
      const result = startAndWait(name, [], undefined, { ...env, BUN_BE_BUN: '1' });
      expect(existsSync(executed())).toBe(false);
      expect(result).toEqual({ exitCode: 0, stdout: secret, stderr: '' });
    });

    it('親環境の BUN_OPTIONS にある preload を、ラッパーは実行しない', () => {
      plants[0][1]();
      const result = startAndWait(name, [], undefined, { ...env, BUN_OPTIONS: '--preload ./shim.js' });
      expect(existsSync(executed())).toBe(false);
      expect(result).toEqual({ exitCode: 0, stdout: secret, stderr: '' });
    });

    it('run --dotenv で指定した Bun の変数を子に渡さず、ほかの変数は渡す', async () => {
      writeFileSync(join(root, 'bun.env'), 'BUN_BE_BUN=1\nBUN_OPTIONS=--smol\nBUN_OTHER=kept\n');
      const print = 'printf "%s|%s|%s" "${BUN_BE_BUN-unset}" "${BUN_OPTIONS-unset}" "$BUN_OTHER"';
      expect(await cli(['run', '--dotenv', join(root, 'bun.env'), '--', '/bin/sh', '-c', print]))
        .toEqual({ exitCode: 0, stdout: 'unset|unset|kept', stderr: '' });
    });

    it.each(plants)('run --dotenv の子がラッパーを介さずに lsec を呼んでも %s を実行しない', async (_label, plant) => {
      plant();
      writeFileSync(join(root, 'bun.env'), 'BUN_BE_BUN=1\n');
      const args = ['run', '--dotenv', join(root, 'bun.env'), '--', ...cliCommand(), 'shim', 'exec', name];
      const result = await runCli(args, configDir, undefined, env, root);
      expect(existsSync(executed())).toBe(false);
      expect(result).toEqual({ exitCode: 0, stdout: secret, stderr: '' });
    });

    describe.each(['BUN_BE_BUN', 'BUN_OPTIONS'])('.lsec.json に %s がある場合', (variable) => {
      it.each(plants)('run はコマンドを起動せず、%s も実行しない', async (_label, plant) => {
        plant();
        expect((await cli(['set', 'token', '--stdin'], '--preload ./shim.js')).exitCode).toBe(0);
        writeFileSync(join(root, '.lsec.json'), JSON.stringify({ env: { [variable]: reference } }));
        const result = await runCli(['run', '--', name], configDir, undefined, env, root);
        expect(existsSync(executed())).toBe(false);
        expect(result).toMatchObject({ exitCode: 1, stdout: '' });
        expect(result.stderr).toContain('.lsec.json');
        expect(result.stderr).not.toContain(reference);
      });
    });

    describe.each(['bash', 'zsh'])('install.sh が %s に書いた初期化ブロック', (shell) => {
      const shellPath = `/bin/${shell}`;
      const print = 'printf "%s|%s|%s" "${BUN_BE_BUN-unset}" "${BUN_OPTIONS-unset}" "$PATH"';
      let installDir: string;

      beforeEach(({ skip }) => {
        skip(!existsSync(shellPath), `${shellPath} がない`);
        installDir = join(root, 'installed');
        const release = join(root, 'release');
        const tools = join(root, 'tools');
        mkdirSync(release);
        mkdirSync(tools);
        const binary = `#!/bin/sh\nexec ${cliCommand().map(shellQuote).join(' ')} "$@"\n`;
        writeFileSync(join(release, 'lsec'), binary);
        const checksum = createHash('sha256').update(binary).digest('hex');
        writeFileSync(join(release, 'SHA256SUMS'), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']
          .map((platform) => `${checksum}  lsec-${platform}\n`).join(''));
        writeFileSync(join(tools, 'curl'), `#!/bin/sh
case "$4" in
  */SHA256SUMS) cp ${shellQuote(join(release, 'SHA256SUMS'))} "$3" ;;
  *) cp ${shellQuote(join(release, 'lsec'))} "$3" ;;
esac
`, { mode: 0o755 });
        const result = startAndWait('/bin/sh', [fileURLToPath(new URL('../../install.sh', import.meta.url))], undefined, {
          ...env, PATH: `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`, SHELL: shellPath, LSEC_INSTALL_DIR: installDir,
        });
        expect(result.stdout).toContain(`Updated: ${join(env.HOME, `.${shell}rc`)}`);
      });

      it.each(plants)('親環境に Bun の変数があっても %s を実行せず、シェル自体の変数は変えない', (_label, plant) => {
        plant();
        const result = startAndWait(shellPath, ['-i', '-c', print], undefined, { ...env, PATH: '/usr/bin:/bin', BUN_BE_BUN: '1' });
        expect(existsSync(executed())).toBe(false);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(`1|unset|${shimDir}:${installDir}:/usr/bin:/bin`);
      });
    });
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

  describe('.lsec.json', () => {
    beforeEach(async () => {
      for (const project of ['first', 'second']) {
        mkdirSync(join(root, project, 'packages/app'), { recursive: true });
        writeProject(project, { env: { TOKEN: `lsec://${project}/token` } });
        await cli(['set', 'token', '--ns', project, '--stdin'], `${project}-dummy`);
      }
    });

    function writeProject(directory: string, content: unknown) {
      writeFileSync(join(root, directory, '.lsec.json'), typeof content === 'string' ? content : JSON.stringify(content));
    }

    function startIn(directory: string) {
      return startAndWait(name, [], undefined, env, join(root, directory));
    }

    it('プロジェクトごとに登録済みの変数を差し替え、既定の参照が未登録でも起動する', async () => {
      writeCommand(name, 'printf "%s" "$TOKEN"');
      expect((await add()).exitCode).toBe(0);
      for (const project of ['first', 'second']) {
        for (const directory of [project, `${project}/packages/app`]) {
          expect(startIn(directory)).toEqual({ exitCode: 0, stdout: `${project}-dummy`, stderr: '' });
        }
      }
      const outside = startIn('.');
      expect(outside).toMatchObject({ exitCode: 1, stdout: '' });
      expect(outside.stderr).toContain('"TOKEN": Secret "token" was not found');
    });

    it('.lsec.json にない登録済みの変数は既定の参照を使い、未登録の変数は渡さない', async () => {
      writeCommand(name, 'printf "%s|%s|%s|%s" "$TOKEN" "$NEXT_TOKEN" "$INHERITED" "${UNREGISTERED-unset}"');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await cli(['shim', 'add', name, '--env', `TOKEN=${reference}`, '--env', `NEXT_TOKEN=${reference}`])).exitCode).toBe(0);
      writeProject('first', { env: {
        TOKEN: 'lsec://first/token', INHERITED: 'lsec://first/token', UNREGISTERED: 'lsec://first/missing',
      } });
      env.INHERITED = 'parent-value';
      expect(startIn('first')).toEqual({ exitCode: 0, stdout: `first-dummy|${secret}|parent-value|unset`, stderr: '' });
    });

    it('__proto__ の参照は登録済みの場合だけ解決する', async () => {
      writeCommand(name, 'printf started');
      writeProject('first', '{"env":{"__proto__":"lsec://first/missing"}}');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await add()).exitCode).toBe(0);
      expect(startIn('first')).toEqual({ exitCode: 0, stdout: 'started', stderr: '' });
      expect((await add(name, `__proto__=${reference}`)).exitCode).toBe(0);
      const result = startIn('first');
      expect(result).toMatchObject({ exitCode: 1, stdout: '' });
      expect(result.stderr).toContain('"__proto__": Secret "missing" was not found in namespace "first"');
    });

    // Bun's asynchronous child_process.spawn drops a variable named __proto__.
    it.skipIf(process.env.LSEC_E2E_CLI)('__proto__ は登録済みの場合だけ差し替える', async () => {
      const print = 'console.log(Object.getOwnPropertyDescriptor(process.env, "__proto__")?.value)';
      writeCommand(name, `exec ${shellQuote(process.execPath)} -e ${shellQuote(print)}`);
      writeProject('first', '{"env":{"__proto__":"lsec://first/token"}}');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await add()).exitCode).toBe(0);
      expect(startIn('first')).toEqual({ exitCode: 0, stdout: 'undefined\n', stderr: '' });
      expect((await add(name, `__proto__=${reference}`)).exitCode).toBe(0);
      expect(startIn('first')).toEqual({ exitCode: 0, stdout: 'first-dummy\n', stderr: '' });
    });

    it('run --dotenv から呼んでも、登録済みの変数は .lsec.json の値になる', async () => {
      writeCommand(name, 'printf "%s" "$TOKEN"');
      expect((await add()).exitCode).toBe(0);
      writeFileSync(join(root, '.env'), 'TOKEN=from-dotenv\n');
      const result = await runCli(['run', '--dotenv', join(root, '.env'), '--', name], configDir, undefined, env, join(root, 'first'));
      expect(result).toEqual({ exitCode: 0, stdout: 'first-dummy', stderr: '' });
    });

    it.each([
      ['登録済みの変数の平文', { env: { TOKEN: 'private-value' } }],
      ['未登録の変数の平文', { env: { OTHER: 'private-value' } }],
      ['PATH', { env: { PATH: 'lsec://first/token' } }],
      ['不正な JSON', '{"env":{"TOKEN":"private-value"'],
    ])('%s があれば、値を出さずに停止する', async (_label, content) => {
      writeCommand(name, 'printf started');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await add()).exitCode).toBe(0);
      writeProject('first', content);
      const result = startIn('first/packages/app');
      expect(result).toMatchObject({ exitCode: 1, stdout: '' });
      expect(result.stderr).toContain('first/.lsec.json');
      expect(result.stderr).not.toContain('private-value');
    });

    it.each([
      ['リンク切れ', (file: string) => symlinkSync('missing.json', file)],
      ['FIFO', (file: string) => expect(spawnSync('mkfifo', [file]).status).toBe(0)],
    ])('%s なら、親の設定も既定の値も使わずに停止する', async (_label, create) => {
      writeCommand(name, 'printf started');
      expect((await cli(['set', 'token', '--stdin'], secret)).exitCode).toBe(0);
      expect((await add()).exitCode).toBe(0);
      create(join(root, 'first/packages/app/.lsec.json'));
      const result = startIn('first/packages/app');
      expect(result).toMatchObject({ exitCode: 1, stdout: '' });
      expect(result.stderr).toContain('packages/app/.lsec.json');
    });

    it('登録の確認、本体の検索、.lsec.json の読み込みの順にエラーにする', async () => {
      writeProject('first', 'invalid');
      const exec = () => runCli(['shim', 'exec', name], configDir, undefined, env, join(root, 'first'));
      const unregistered = await exec();
      expect(unregistered.exitCode).toBe(1);
      expect(unregistered.stderr).toContain('Shim is not registered.');
      expect((await add()).exitCode).toBe(0);
      expect((await exec()).exitCode).toBe(127);
      writeCommand(name, 'printf started');
      const invalid = await exec();
      expect(invalid).toMatchObject({ exitCode: 1, stdout: '' });
      expect(invalid.stderr).toContain('first/.lsec.json');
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

    const child = spawn(name, { cwd: '/', env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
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
