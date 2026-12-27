import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomic } from './atomic-file.js';
import { parseSecretRef } from './secret-ref.js';
import { validateCommand, WRAPPER_PREFIX } from './shim-path.js';
import { withStoreLock } from './store-lock.js';

type ShimEnv = Record<string, string>;
type ShimDefinitions = Record<string, ShimEnv>;
type WrapperState = 'missing' | 'managed' | 'unmanaged';

const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const RUNTIME_NAME = new RegExp('^(?:PATH|HOME|ENV|BASH_ENV|ZDOTDIR|SHELLOPTS|NODE_OPTIONS|NODE_PATH|' +
  'ELECTRON_RUN_AS_NODE|LOCAL_SECRET_CONFIG_DIR|(?:BUN|LD|DYLD|XDG|GIT)_.*)$');
export const RUNTIME_NAME_HINT = 'PATH or another variable that changes how programs run, such as HOME, NODE_OPTIONS or GIT_*';
const INVALID_ASSIGNMENT = 'Invalid shim environment assignment. Expected NAME=lsec://namespace/key, ' +
  `where NAME is not ${RUNTIME_NAME_HINT}.`;
const INVALID_DEFINITIONS = 'Invalid shim definitions. Repair shims.json before continuing.';

export function validateAssignment(name: string, reference: unknown): asserts reference is string {
  if (RUNTIME_NAME.test(name)) throw new Error(INVALID_ASSIGNMENT);
  validateStoredAssignment(name, reference);
}

// Applying RUNTIME_NAME here would let one definition saved by an older version
// disable every shim, including the command that removes it.
function validateStoredAssignment(name: string, reference: unknown): asserts reference is string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name === 'PATH' ||
      typeof reference !== 'string' || reference.includes('\0')) {
    throw new Error(INVALID_ASSIGNMENT);
  }
  try {
    parseSecretRef(reference);
  } catch {
    throw new Error(INVALID_ASSIGNMENT);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDefinitions(data: string): ShimDefinitions {
  const result: ShimDefinitions = Object.create(null);
  try {
    const parsed: unknown = JSON.parse(data);
    if (!isRecord(parsed)) throw new Error(INVALID_DEFINITIONS);
    for (const [name, env] of Object.entries(parsed)) {
      validateCommand(name);
      if (!isRecord(env) || Object.keys(env).length === 0) throw new Error(INVALID_DEFINITIONS);
      const entries: ShimEnv = Object.create(null);
      for (const [key, reference] of Object.entries(env)) {
        validateStoredAssignment(key, reference);
        entries[key] = reference;
      }
      result[name] = entries;
    }
  } catch {
    throw new Error(INVALID_DEFINITIONS);
  }
  return result;
}

export function quoteShell(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'";
}

function wrapperMarker(owner: string, name: string): string {
  return `${WRAPPER_PREFIX}${name} ${owner}\n`;
}

function readWrapperState(file: string, marker: string): WrapperState {
  let fd: number;
  try {
    fd = fs.openSync(file, READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ELOOP' || code === 'ENXIO' || code === 'EACCES') return 'unmanaged';
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return 'unmanaged';
    const header = Buffer.alloc(Buffer.byteLength(marker));
    const read = fs.readSync(fd, header, 0, header.length, 0);
    return read === header.length && header.toString('utf8') === marker ? 'managed' : 'unmanaged';
  } finally {
    fs.closeSync(fd);
  }
}

function assertManageable(file: string, marker: string): 'missing' | 'managed' {
  const state = readWrapperState(file, marker);
  if (state === 'unmanaged') throw new Error(`Cannot replace unmanaged shim file at ${file}.`);
  return state;
}

export class ShimStore {
  private readonly definitionsPath: string;

  constructor(
    private readonly configDir: string,
    private readonly shimDir: string,
    private readonly launcher: string[],
  ) {
    this.definitionsPath = path.join(configDir, 'shims.json');
  }

  list(): ShimDefinitions {
    let fd: number;
    try {
      fd = fs.openSync(this.definitionsPath, READ_FLAGS);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return Object.create(null);
      if (code === 'ELOOP') throw new Error(INVALID_DEFINITIONS);
      throw error;
    }
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(INVALID_DEFINITIONS);
      return readDefinitions(fs.readFileSync(fd, 'utf8'));
    } finally {
      fs.closeSync(fd);
    }
  }

  add(name: string, entries: string[]): void {
    validateCommand(name);
    if (entries.length === 0) throw new Error(INVALID_ASSIGNMENT);
    const env: ShimEnv = Object.create(null);
    for (const entry of entries) {
      const separator = entry.indexOf('=');
      if (separator === -1) throw new Error(INVALID_ASSIGNMENT);
      const key = entry.slice(0, separator);
      const reference = entry.slice(separator + 1);
      validateAssignment(key, reference);
      env[key] = reference;
    }
    withStoreLock(this.configDir, () => {
      const definitions = this.list();
      this.ensureShimDirectory();
      const marker = wrapperMarker(this.owner(), name);
      assertManageable(path.join(this.shimDir, name), marker);
      definitions[name] = env;
      this.save(definitions);
      this.publish(name, marker);
    });
  }

  remove(name: string): void {
    validateCommand(name);
    withStoreLock(this.configDir, () => {
      const definitions = this.list();
      if (!Object.hasOwn(definitions, name)) throw new Error(`Shim "${name}" is not defined.`);
      delete definitions[name];
      this.save(definitions);
      if (!this.hasShimDirectory()) return;
      this.removeWrapper(name, this.owner());
    });
  }

  rehash(): void {
    withStoreLock(this.configDir, () => {
      const definitions = this.list();
      this.ensureShimDirectory();
      const owner = this.owner();
      const names = Object.keys(definitions);
      for (const name of names) assertManageable(path.join(this.shimDir, name), wrapperMarker(owner, name));
      for (const name of names) this.publish(name, wrapperMarker(owner, name));
      for (const file of fs.readdirSync(this.shimDir, { withFileTypes: true })) {
        if (!file.isFile() || Object.hasOwn(definitions, file.name)) continue;
        this.removeWrapper(file.name, owner);
      }
    });
  }

  private save(definitions: ShimDefinitions): void {
    writeFileAtomic(this.definitionsPath, JSON.stringify(definitions, null, 2) + '\n');
  }

  private owner(): string {
    return createHash('sha256').update(fs.realpathSync(this.configDir)).digest('hex');
  }

  private ensureShimDirectory(): void {
    fs.mkdirSync(this.shimDir, { recursive: true, mode: 0o700 });
    if (!this.hasShimDirectory()) throw new Error(`Shim directory is missing at ${this.shimDir}.`);
  }

  private hasShimDirectory(): boolean {
    const directory = fs.lstatSync(this.shimDir, { throwIfNoEntry: false });
    if (!directory) return false;
    if (!directory.isDirectory()) throw new Error(`Expected a shim directory at ${this.shimDir}.`);
    return true;
  }

  private publish(name: string, marker: string): void {
    const file = path.join(this.shimDir, name);
    const temp = path.join(this.shimDir, `.lsec-${randomUUID()}.tmp`);
    const command = [...this.launcher, 'shim', 'exec', name].map(quoteShell).join(' ');
    const fd = fs.openSync(temp, 'wx', 0o600);
    let tempExists = true;
    try {
      try {
        fs.writeFileSync(fd, `${marker}unset BUN_BE_BUN BUN_OPTIONS\nexec ${command} "$@"\n`);
        fs.fchmodSync(fd, 0o755);
      } finally {
        fs.closeSync(fd);
      }
      if (assertManageable(file, marker) === 'missing') {
        fs.linkSync(temp, file);
      } else {
        fs.renameSync(temp, file);
        tempExists = false;
      }
    } finally {
      if (tempExists) fs.unlinkSync(temp);
    }
  }

  private removeWrapper(name: string, owner: string): void {
    const file = path.join(this.shimDir, name);
    if (readWrapperState(file, wrapperMarker(owner, name)) === 'managed') fs.unlinkSync(file);
  }
}
