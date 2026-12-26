#!/usr/bin/env node
/**
 * Commander-based CLI (bin: lsec) for local-secret.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { resolveConfigDir } from './paths.js';
import { findCommand } from './shim-path.js';
import { quoteShell, ShimStore } from './shim-store.js';
import { Command } from 'commander';
import pkg from '../package.json' with { type: 'json' };
import { formatSecretRef, parseEnvFile, parseSecretRef, resolveEnv, validateRunEnv, SecretStore, type EnvFileEntry } from './index.js';
import { PromptError, promptConfirm, promptHiddenPassword } from './prompt.js';
import { escapePath, loadProjectConfig, type ProjectConfig } from './project-config.js';
import { runChildProcess } from './run-child-process.js';

/**
 * Environment variable used to override the configDir used by every command
 * in this process. Primarily for e2e test isolation (a temp directory is
 * injected here instead of the real `~/.config/local-secret`), but also
 * usable by anyone who wants a non-default storage location.
 */
const CONFIG_DIR_ENV_VAR = 'LOCAL_SECRET_CONFIG_DIR';

async function storeOperation<T>(operation: () => T): Promise<T> {
  const interrupt = () => process.exit(130);
  const terminate = () => process.exit(143);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    return operation();
  } finally {
    // Signal callbacks cannot run during synchronous I/O. Allow a poll phase
    // after lock release, before printing secrets or starting a child.
    await setImmediate();
    await setImmediate();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

function createStore(): SecretStore {
  const configDir = process.env[CONFIG_DIR_ENV_VAR];
  return configDir ? new SecretStore({ configDir }) : new SecretStore();
}

/** Reads all of `stream` and returns it as a UTF-8 string with one trailing `\n` (or `\r\n`) stripped, if present. */
async function readStdin(stream: NodeJS.ReadableStream = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  if (raw.endsWith('\r\n')) return raw.slice(0, -2);
  if (raw.endsWith('\n')) return raw.slice(0, -1);
  return raw;
}

/**
 * Resolves the value to store for `set`: from stdin (--stdin, for scripts)
 * or from a single hidden interactive prompt (default, for terminals).
 * Throws if the resolved value is empty, or if an interactive prompt is
 * requested on a non-terminal stdin (which would otherwise hang waiting
 * for input).
 */
async function resolveSetValue(useStdin: boolean): Promise<string> {
  let value: string;
  if (useStdin) {
    value = await readStdin();
  } else {
    if (!process.stdin.isTTY) {
      throw new Error(
        'Input is not a terminal, so an interactive prompt cannot be shown. Pipe the value in and pass --stdin instead.'
      );
    }
    value = await promptHiddenPassword('Enter secret value (input is hidden): ');
  }
  if (value === '') {
    throw new Error('Secret value must not be empty.');
  }
  return value;
}

function printError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
}

const program = new Command();

program
  .name('lsec')
  .description('Encrypted local secret store (library + CLI)')
  .version(pkg.version)
  // Without this, a bare `--version`/`--help` appearing anywhere in argv
  // (e.g. because the user forgot the "--" before <command> in `run`, see
  // below) is swallowed by *this* top-level program instead of being passed
  // through to the child command, silently doing the wrong thing instead of
  // running <command> at all.
  .enablePositionalOptions();

program
  .command('set')
  .description('Store an encrypted secret value under <key>')
  .argument('<key>', 'Secret key name')
  .option('--ns <namespace>', 'Namespace to store the secret in (default: global)')
  .option('--stdin', 'Read the value from stdin instead of an interactive hidden prompt')
  .action(async (key: string, opts: { ns?: string; stdin?: boolean }) => {
    const value = await resolveSetValue(Boolean(opts.stdin));
    const store = createStore();
    await storeOperation(() => store.set(key, value, { namespace: opts.ns }));
    const location = opts.ns ? ` in namespace "${opts.ns}"` : '';
    process.stderr.write(`Secret "${key}" saved${location}.\n`);
  });

program
  .command('get')
  .description(
    'Print the decrypted value of <key> to stdout (no trailing newline when piped; adds one in a terminal)'
  )
  .argument('<key>', 'Secret key name')
  .option('--ns <namespace>', 'Namespace to read the secret from (default: global)')
  .action(async (key: string, opts: { ns?: string }) => {
    const store = createStore();
    const value = await storeOperation(() => store.get(key, { namespace: opts.ns }));
    process.stdout.write(value);
    if (process.stdout.isTTY) process.stdout.write('\n');
  });

program
  .command('has')
  .description(
    'Check whether <key> is registered, without printing anything: exit 0 if present, exit 1 if not'
  )
  .argument('<key>', 'Secret key name')
  .option('--ns <namespace>', 'Namespace to check (default: global)')
  .action(async (key: string, opts: { ns?: string }) => {
    const store = createStore();
    const present = await storeOperation(() => store.has(key, { namespace: opts.ns }));
    if (!present) {
      process.exitCode = 1;
    }
  });

program
  .command('list')
  .description('List registered secret key names; in a terminal, also show the references in the .lsec.json in use')
  .option('--ns <namespace>', 'Namespace to list (default: global)')
  .option('--all', 'List keys across every namespace, including global')
  .option('--refs', 'Print each key as a copy-pastable lsec://<namespace>/<key> reference (the format `lsec run` resolves)')
  .action(async (opts: { ns?: string; all?: boolean; refs?: boolean }) => {
    if (opts.ns && opts.all) {
      throw new Error('--ns and --all are mutually exclusive.');
    }
    const store = createStore();
    // namespace `undefined` = the global container; formatSecretRef and the
    // grouped display below both render it as "global".
    const sections = await storeOperation((): Array<[string | undefined, string[]]> => opts.all
      ? [
          [undefined, store.list()],
          ...store.namespaces().map((namespace): [string | undefined, string[]] => [
            namespace,
            store.list({ namespace }),
          ]),
        ]
      : [[opts.ns, store.list({ namespace: opts.ns })]]);

    if (opts.refs) {
      for (const [namespace, keys] of sections) {
        for (const key of keys) {
          try {
            console.log(formatSecretRef({ namespace, key }));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`Warning: skipping "${key}": ${msg}`);
          }
        }
      }
      return;
    }

    const project = process.stdout.isTTY ? projectForList(opts.ns) : undefined;
    if (project) {
      console.log(`project (${escapePath(project.path)}):`);
      for (const { key, value } of project.entries) {
        console.log(`  ${key} -> ${value}`);
      }
    }
    if (opts.all || project) {
      for (const [namespace, keys] of sections) {
        if (keys.length === 0) continue;
        console.log(`${namespace || 'global'}:`);
        for (const key of keys) {
          console.log(`  ${key}`);
        }
      }
    } else {
      for (const [, keys] of sections) {
        for (const key of keys) {
          console.log(key);
        }
      }
    }
  });

function projectForList(namespace?: string): ProjectConfig | undefined {
  try {
    const project = loadProjectConfig();
    if (!project) return undefined;
    const entries = project.entries.filter(({ value }) => !namespace || parseSecretRef(value).namespace === namespace);
    return entries.length > 0 ? { ...project, entries } : undefined;
  } catch (err) {
    process.stderr.write(`Warning: ${err instanceof Error ? err.message : String(err)}\n`);
    return undefined;
  }
}

program
  .command('delete')
  .description('Remove a secret. Succeeds (idempotently) even if <key> was not registered.')
  .argument('<key>', 'Secret key name')
  .option('--ns <namespace>', 'Namespace to delete from (default: global)')
  .action(async (key: string, opts: { ns?: string }) => {
    const store = createStore();
    const removed = await storeOperation(() => store.delete(key, { namespace: opts.ns }));
    process.stderr.write(
      removed ? `Secret "${key}" deleted.\n` : `Secret "${key}" was not found; nothing to delete.\n`
    );
  });

program
  .command('delete-namespace')
  .description(
    'Remove an entire namespace, including every key stored in it. Succeeds (idempotently) even if <namespace> was not registered.'
  )
  .argument('<namespace>', 'Namespace to delete')
  .option('-y, --yes', 'Skip the interactive confirmation prompt')
  .action(async (namespace: string, opts: { yes?: boolean }) => {
    const store = createStore();
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        throw new Error(
          'Input is not a terminal, so an interactive prompt cannot be shown. Pass --yes instead.'
        );
      }
      const keyCount = await storeOperation(() => store.list({ namespace }).length);
      const confirmed = await promptConfirm(
        `Delete namespace "${namespace}" and its ${keyCount} key(s)? [y/N] `
      );
      if (!confirmed) {
        process.stderr.write('Aborted.\n');
        return;
      }
    }
    const removed = await storeOperation(() => store.deleteNamespace(namespace));
    process.stderr.write(
      removed
        ? `Namespace "${namespace}" deleted.\n`
        : `Namespace "${namespace}" was not found; nothing to delete.\n`
    );
  });

program
  .command('rotate-key')
  .description('Generate a new master.key and re-encrypt all stored secrets under it')
  .option('-y, --yes', 'Skip the interactive confirmation prompt')
  .action(async (opts: { yes?: boolean }) => {
    const store = createStore();
    if (!opts.yes) {
      if (!process.stdin.isTTY) {
        throw new Error(
          'Input is not a terminal, so an interactive prompt cannot be shown. Pass --yes instead.'
        );
      }
      const confirmed = await promptConfirm('Rotate master.key and re-encrypt all stored secrets? [y/N] ');
      if (!confirmed) {
        process.stderr.write('Aborted.\n');
        return;
      }
    }
    const count = await storeOperation(() => store.rotateMasterKey());
    process.stderr.write(`master.key rotated; re-encrypted ${count} secret(s).\n`);
  });

program
  .command('run')
  .description(
    'Run <command> [args...] with lsec://<namespace>/<key> references in the environment, the nearest .lsec.json in the current or a parent directory, and --dotenv ' +
      'resolved into real secret values, only for the duration of the child process (like 1Password\'s `op run`). For the same variable, --dotenv overrides .lsec.json, which overrides the environment. ' +
      'Use "--" before <command> so its own flags are passed through instead of being parsed by this command ' +
      '(NOTE: --env-file is deliberately not used as the flag name here — it collides with Node.js\'s own ' +
      '`--env-file` runtime flag, which Node intercepts before this CLI even runs, regardless of where in argv it appears).'
  )
  .option(
    '--dotenv <path>',
    'Load additional KEY=VALUE entries from a .env-style file; values may be lsec://<namespace>/<key> references'
  )
  .argument('<command>', 'Command to execute')
  .argument('[args...]', 'Arguments to pass to <command>')
  // Once <command> (the first positional argument) is seen, every remaining
  // token — including ones that look like options, e.g. "--version" meant
  // for <command> itself — is treated as a plain positional argument for
  // *this* command instead of being parsed as an option of `run` or of the
  // top-level `lsec` program (see also `program.enablePositionalOptions()`
  // above). This is what makes `lsec run node --version` correctly run node
  // instead of silently printing lsec's own version.
  .passThroughOptions()
  .action(async (command: string, args: string[], opts: { dotenv?: string }) => {
    let envFileEntries: EnvFileEntry[] = loadProjectConfig()?.entries ?? [];
    if (opts.dotenv) {
      let content: string;
      try {
        content = readFileSync(opts.dotenv, 'utf-8');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not read --dotenv file "${opts.dotenv}": ${msg}`);
      }
      envFileEntries = envFileEntries.concat(parseEnvFile(content));
    }

    await run(command, args, envFileEntries);
  });

async function run(command: string, args: string[], envFileEntries: EnvFileEntry[]) {
  const store = createStore();
  const env = await storeOperation(() => resolveEnv({
    processEnv: process.env,
    envFileEntries,
    resolveSecret: (ref) => store.get(ref.key, { namespace: ref.namespace }),
  }));
  validateRunEnv(env);
  process.exitCode = await runChildProcess(command, args, env);
}

function shimDirectory(): string {
  const data = process.env.XDG_DATA_HOME;
  const dir = join(data && isAbsolute(data) ? data : join(homedir(), '.local/share'), 'lsec/shims');
  if (/[:\r\n]/.test(dir)) throw new Error('Invalid shim directory for PATH.');
  return dir;
}

function shimStore(): ShimStore {
  const config = resolveConfigDir({ configDir: process.env[CONFIG_DIR_ENV_VAR] });
  // Stop Node from consuming the wrapped command's --env-file before the CLI starts.
  const launcher = process.versions.bun ? [process.execPath] : [process.execPath, '--', process.argv[1]];
  return new ShimStore(config, shimDirectory(), launcher);
}

function lookup(name: string) {
  const file = findCommand(name, shimDirectory(), process.env.PATH ?? '/usr/bin:/bin');
  if (!file) {
    process.stderr.write(`${name}: command not found\n`);
    process.exitCode = 127;
  }
  return file;
}

const shim = program.command('shim').description('Manage command wrappers for secret injection').enablePositionalOptions();

shim.command('add <name>')
  .description('Create or replace a shim')
  .requiredOption('--env <NAME=lsec://namespace/key>', 'Secret reference (repeatable)',
    (entry: string, entries: string[]) => [...entries, entry], [] as string[])
  .action((name, opts) => storeOperation(() => shimStore().add(name, opts.env)));

shim.command('list').description('List commands and references').action(async () => {
  const definitions = await storeOperation(() => shimStore().list());
  for (const [name, refs] of Object.entries(definitions)) {
    console.log(name, ...Object.entries(refs).map(([key, value]) => `${key}=${value}`));
  }
});

shim.command('remove <name>').description('Remove a shim').action(name => storeOperation(() => shimStore().remove(name)));
shim.command('rehash').description('Rebuild wrappers after moving lsec').action(() => storeOperation(() => shimStore().rehash()));
shim.command('init').description('Print the shell PATH setup').action(() => {
  console.log(`export PATH=${quoteShell(shimDirectory())}\${PATH:+:"$PATH"}`);
});
shim.command('which <name>').description('Print the executable behind a shim').action(name => {
  const file = lookup(name);
  if (file) console.log(file);
});

shim.command('exec <name> [args...]')
  .description('Run the configured command with its secrets')
  .passThroughOptions()
  .action(async (name: string, args: string[]) => {
    const definitions = await storeOperation(() => shimStore().list());
    if (!Object.hasOwn(definitions, name)) throw new Error('Shim is not registered.');
    const file = lookup(name);
    if (!file) return;
    const defaults = Object.entries(definitions[name]).map(([key, value]) => ({ key, value }));
    const overrides = loadProjectConfig()?.entries.filter(({ key }) => Object.hasOwn(definitions[name], key)) ?? [];
    await run(file, args, [...defaults, ...overrides]);
  });

program
  .command('namespaces')
  .description('List namespace names that have been used at least once')
  .action(async () => {
    const store = createStore();
    const namespaces = await storeOperation(() => store.namespaces());
    for (const namespace of namespaces) {
      console.log(namespace);
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  printError(err);
  process.exitCode = err instanceof PromptError ? err.exitCode : 1;
});
