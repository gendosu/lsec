/**
 * e2e test helpers for the local-secret CLI: run the built CLI (dist/cli.js)
 * as a child process against an isolated, temporary configDir (injected via
 * LOCAL_SECRET_CONFIG_DIR), so tests never touch the real
 * `~/.config/local-secret`.
 *
 * Mirrors the pattern in local-secret's tests/e2e/helpers.ts (runCli /
 * createTmpHome / cleanupTmpHome), adapted for local-secret: no real
 * external server is required, so there is no readE2EEnv()-style
 * skip-if-unconfigured gate — these tests always run.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// The repository, the temporary directory, or their parents may contain a developer's own .lsec.json.
const WORKING_DIRECTORY = '/';
const PTY_HARNESS = fileURLToPath(new URL('./prompt-pty.py', import.meta.url));
const CLI_PATH = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

/**
 * When set, e2e tests spawn this executable directly (no node interpreter)
 * instead of `node dist/cli.js` — used to run the same suite against the
 * bun-compiled single binary (e.g. `LSEC_E2E_CLI=$PWD/bin/lsec pnpm test:e2e`).
 */
const CLI_OVERRIDE = process.env.LSEC_E2E_CLI && path.resolve(process.env.LSEC_E2E_CLI);

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Creates a fresh, empty temporary directory to use as an isolated configDir. Caller must clean it up with {@link cleanupTmpConfigDir}. */
export function createTmpConfigDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'local-secret-e2e-'));
}

/** Removes a temporary configDir created by {@link createTmpConfigDir}. */
export function cleanupTmpConfigDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The command line that starts the CLI under test, without arguments. */
export function cliCommand(): string[] {
  return CLI_OVERRIDE ? [CLI_OVERRIDE] : [process.execPath, CLI_PATH];
}

function childEnv(configDir: string, extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  // The isolated store cannot resolve the developer's own references.
  const inherited = Object.entries(process.env).filter(([, value]) => !value?.startsWith('lsec://'));
  return { ...Object.fromEntries(inherited), LOCAL_SECRET_CONFIG_DIR: configDir, ...extraEnv };
}

/** Starts the same isolated CLI as runCli, exposing its lifetime for signal tests. */
export function startCli(
  args: string[],
  configDir: string,
  extraEnv?: Record<string, string>,
  options: { detached?: boolean; cwd?: string } = {}
): ChildProcessWithoutNullStreams {
  const execPath = CLI_OVERRIDE || process.execPath;
  const execArgs = CLI_OVERRIDE ? args : [CLI_PATH, ...args];
  if (!fs.existsSync(CLI_OVERRIDE || CLI_PATH)) {
    throw new Error(
      CLI_OVERRIDE
        ? `LSEC_E2E_CLI=${CLI_OVERRIDE} does not exist. Run "pnpm build:bun" (or fix the path) first.`
        : `${CLI_PATH} does not exist. Run "pnpm build" before running e2e tests.`
    );
  }
  const child = spawn(execPath, execArgs, {
    cwd: WORKING_DIRECTORY,
    ...options,
    env: childEnv(configDir, extraEnv),
  });
  // Fast argument failures can close stdin before a test finishes writing.
  child.stdin.on('error', () => {});
  return child;
}

/**
 * Runs the built CLI (`dist/cli.js`, requires `pnpm build` to have been run
 * first) as a child process with `LOCAL_SECRET_CONFIG_DIR` set to `configDir`.
 *
 * If `input` is given, it is written to the child's stdin and the stream is
 * then closed (so `set --stdin` and non-interactive commands never hang
 * waiting for input); otherwise stdin is closed immediately.
 *
 * `extraEnv` is merged on top of the inherited `process.env` (minus its
 * `lsec://` references, after `LOCAL_SECRET_CONFIG_DIR`), primarily so `run` e2e tests can set a parent
 * environment variable to a `lsec://` reference and assert it gets resolved
 * for the grandchild process.
 */
export function runCli(
  args: string[],
  configDir: string,
  input?: string,
  extraEnv?: Record<string, string>,
  cwd?: string
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = startCli(args, configDir, extraEnv, cwd === undefined ? {} : { cwd });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

/** Runs the CLI in a terminal and sends `input` once `prompt` appears in its output. */
export async function runCliInPty(
  args: string[],
  configDir: string,
  prompt: string,
  input: string | string[] = '',
  cwd = WORKING_DIRECTORY,
  breakStdout?: 'before-start' | 'after-prompt' | 'after-first-input'
): Promise<RunResult & { terminalRestored: boolean; parentInputBytes: number }> {
  const command = [...cliCommand(), ...args];
  const spec = { command, prompt, input, breakStdout };
  const { stdout } = await promisify(execFile)('python3', [PTY_HARNESS, JSON.stringify(spec)], {
    cwd,
    env: childEnv(configDir),
    timeout: 15000,
  });
  return JSON.parse(stdout);
}
