import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTmpConfigDir, createTmpConfigDir, runCli, runCliInPty } from './helpers.js';

const hiddenQuestion = 'Enter secret value (input is hidden): ';
const secret = 'pty-sensitive-dummy';
const pasteStart = '\x1b[200~';
const pasteEnd = '\x1b[201~';
const enablePaste = '\x1b[?2004h';
const disablePaste = '\x1b[?2004l';
let configDir: string;

beforeEach(() => { configDir = createTmpConfigDir(); });
afterEach(() => { cleanupTmpConfigDir(configDir); });

async function prompt(args: string[], question: string, input: string | string[]) {
  const result = await runCliInPty(args, configDir, question, input);
  expect(result.terminalRestored).toBe(true);
  if (question === hiddenQuestion) {
    expect(result.stdout.indexOf(enablePaste)).toBeGreaterThanOrEqual(0);
    expect(result.stdout.indexOf(enablePaste)).toBeLessThan(result.stdout.indexOf(question));
    expect(result.stdout.indexOf(disablePaste)).toBeGreaterThan(result.stdout.lastIndexOf(question));
  } else {
    expect(result.stdout).not.toContain(enablePaste);
    expect(result.stdout).not.toContain(disablePaste);
  }
  return result;
}

function snapshot() {
  return readdirSync(configDir).sort().map((name) => [name, readFileSync(join(configDir, name))]);
}

async function seed() {
  expect((await runCli(['set', 'token', '--ns', 'work', '--stdin'], configDir, secret)).exitCode).toBe(0);
}

const interruptions = [
  ['Ctrl-C', '\x03', 130],
  ['partial input + Ctrl-C', 'y' + secret + '\x03', 130],
  ['Ctrl-D / EOF', '\x04', 1],
] as const;

describe('interactive set (PTY)', () => {
  it.each([
    ['bracketed CR', [pasteStart + secret + '\rsecond-line' + pasteEnd]],
    ['bracketed CRLF and split markers', ['\x1b[20', '0~' + secret + '\r', '\nsecond-line\x1b[', '201~']],
    ['unbracketed LF', [secret + '\n', 'second-line']],
    ['unbracketed second newline', [secret + '\r', '\n', '\r']],
    ['bracketed >4KB', [pasteStart + secret + '\n', ...Array(8).fill('second-line\n'.repeat(100)), pasteEnd]],
    ['unbracketed >4KB', [secret + '\n', ...Array(8).fill('second-line\n'.repeat(100))]],
  ] as const)('rejects %s multiline paste, drains input, and preserves the existing store', async (_label, chunks) => {
    await seed();
    const before = snapshot();
    const result = await runCliInPty(['set', 'token', '--ns', 'work'], configDir, hiddenQuestion, [...chunks]);
    expect(result.parentInputBytes).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No value was saved');
    expect(result.stderr).toContain('lsec set <key> --stdin < file');
    expect(result.stdout + result.stderr).not.toMatch(/pty-sensitive-dummy|second-line|Secret .* saved/);
    expect(result.stdout).toContain(disablePaste);
    expect(result.terminalRestored).toBe(true);
    expect(snapshot()).toEqual(before);
  });

  it.each(['\r', '\n', '\r\n'])('saves a bracketed paste with one trailing %j', async (newline) => {
    const result = await prompt(['set', 'token'], hiddenQuestion, [pasteStart + secret + newline, pasteEnd]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect((await runCli(['get', 'token'], configDir)).stdout).toBe(secret);
  });

  it('saves a single-line paste after Enter', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, [pasteStart + secret + pasteEnd, '\r']);
    expect(result.exitCode).toBe(0);
    expect((await runCli(['get', 'token'], configDir)).stdout).toBe(secret);
  });

  it('saves an unbracketed line when its trailing CRLF spans chunks', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, [secret + '\r', '\n']);
    expect(result.exitCode).toBe(0);
    expect(result.parentInputBytes).toBe(0);
    expect((await runCli(['get', 'token'], configDir)).stdout).toBe(secret);
  });

  it('rejects a multiline paste into a fresh store', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, pasteStart + secret + '\nsecond-line' + pasteEnd);
    expect(result.exitCode).toBe(1);
    expect(snapshot()).toEqual([]);
  });

  it.each([
    ['Ctrl-C', '\x03', 130],
    ['Ctrl-D', '\x04', 1],
    ['Ctrl-Z', '\x1a', 1],
  ] as const)('drains a bracketed paste containing %s before the first newline', async (_label, key, code) => {
    const chunks = [pasteStart, key, secret + '\n', 'second-line\n', pasteEnd];
    const result = await prompt(['set', 'token'], hiddenQuestion, chunks);
    expect(result.parentInputBytes).toBe(0);
    expect(result.exitCode).toBe(code);
    expect(result.stdout + result.stderr).not.toMatch(/pty-sensitive-dummy|second-line|Secret .* saved/);
    expect(snapshot()).toEqual([]);
  });

  it.each(['\x03', '\x04', '\x1a'])('drains a bracketed paste containing %j after the first newline', async (key) => {
    const chunks = [pasteStart + secret + '\n', key, 'second-line\n', pasteEnd];
    const result = await prompt(['set', 'token'], hiddenQuestion, chunks);
    expect(result.parentInputBytes).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No value was saved');
    expect(snapshot()).toEqual([]);
  });

  it.each(['\x03', '\x1a'])('drains a bracketed paste containing Escape, Enter, and %j', async (key) => {
    const chunks = [pasteStart + secret + '\x1b\r', key, 'second-line\n', pasteEnd];
    const result = await prompt(['set', 'token'], hiddenQuestion, chunks);
    expect(result.parentInputBytes).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('No value was saved');
    expect(snapshot()).toEqual([]);
  });

  it('rejects an unterminated bracketed paste without hanging or saving', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, pasteStart + secret + '\n');
    expect(result.exitCode).toBe(1);
    expect(snapshot()).toEqual([]);
  });

  it.each(interruptions)('%s fails without creating a store', async (_label, input, code) => {
    const result = await prompt(['set', 'token'], hiddenQuestion, input);
    expect(result.exitCode).toBe(code);
    expect(result.stderr).toContain('Error: Interactive');
    expect(result.stderr).not.toContain('saved');
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(snapshot()).toEqual([]);
  });

  // Bun's stdout pipe does not report EPIPE in these cases, leaving the prompt waiting for input.
  it.skipIf(process.env.LSEC_E2E_CLI).each(['before-start', 'after-prompt'] as const)(
    'reports a sanitized error for a stdout pipe broken %s', async (when) => {
      const result = await runCliInPty(['set', 'token'], configDir, hiddenQuestion, secret + '\r', undefined, when);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe('Error: Interactive prompt failed.\n');
      expect(result.terminalRestored).toBe(true);
      expect(snapshot()).toEqual([]);
    },
  );

  it.skipIf(process.env.LSEC_E2E_CLI).each([
    ['multiline', '\nsecond-line\n'],
    ['single-line', 'end'],
  ])('drains a %s paste when the stdout pipe breaks partway through it', async (_label, rest) => {
    // Moving the cursor makes readline write to the broken pipe.
    const chunks = [pasteStart, secret + '\x1b[D', 'more', rest, pasteEnd];
    const result = await runCliInPty(['set', 'token'], configDir, hiddenQuestion, chunks, undefined, 'after-first-input');
    expect(result.parentInputBytes).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe('Error: Interactive prompt failed.\n');
    expect(result.terminalRestored).toBe(true);
    expect(snapshot()).toEqual([]);
  });

  it.each(interruptions)('%s preserves the existing value and files', async (_label, input, code) => {
    await seed();
    const before = snapshot();
    const result = await prompt(['set', 'token', '--ns', 'work'], hiddenQuestion, input);
    expect(result.exitCode).toBe(code);
    expect(result.stderr).not.toContain('saved');
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(snapshot()).toEqual(before);
    expect((await runCli(['get', 'token', '--ns', 'work'], configDir)).stdout).toBe(secret);
  });

  it('saves a submitted value without displaying it', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, secret + '\r');
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('saved');
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect((await runCli(['get', 'token'], configDir)).stdout).toBe(secret);
  });

  it('rejects an explicitly submitted empty value', async () => {
    const result = await prompt(['set', 'token'], hiddenQuestion, '\r');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('must not be empty');
    expect(snapshot()).toEqual([]);
  });
});

describe.each([
  ['rotate-key', ['rotate-key'], 'Rotate master.key and re-encrypt all stored secrets? [y/N] '],
  ['delete-namespace', ['delete-namespace', 'work'], 'Delete namespace "work" and its 1 key(s)? [y/N] '],
] as const)('%s confirmation (PTY)', (name, args, question) => {
  it.each(interruptions)('%s leaves keys, data, and the namespace untouched', async (_label, input, code) => {
    await seed();
    const before = snapshot();
    const result = await prompt([...args], question, input);
    expect(result.exitCode).toBe(code);
    expect(result.stderr).toContain('Error: Interactive');
    expect(result.stderr).not.toMatch(/rotated|deleted|Aborted/);
    expect(snapshot()).toEqual(before);
    expect((await runCli(['get', 'token', '--ns', 'work'], configDir)).stdout).toBe(secret);
  });

  it.each(interruptions)('%s also preserves an existing recovery backup', async (_label, input, code) => {
    await seed();
    copyFileSync(join(configDir, 'master.key'), join(configDir, 'master.key.bak'));
    const before = snapshot();
    const result = await prompt([...args], question, input);
    expect(result.exitCode).toBe(code);
    expect(snapshot()).toEqual(before);
  });

  it.each(['n\r', '\r'])('%j explicitly cancels with exit 0', async (input) => {
    await seed();
    const before = snapshot();
    const result = await prompt([...args], question, input);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Aborted.');
    expect(snapshot()).toEqual(before);
  });

  it('performs the operation only after y + Enter', async () => {
    await seed();
    const keyBefore = readFileSync(join(configDir, 'master.key'));
    const result = await prompt([...args], question, 'y\r');
    expect(result.exitCode).toBe(0);
    if (name === 'rotate-key') {
      expect(result.stderr).toContain('rotated');
      expect(readFileSync(join(configDir, 'master.key'))).not.toEqual(keyBefore);
      expect((await runCli(['get', 'token', '--ns', 'work'], configDir)).stdout).toBe(secret);
    } else {
      expect(result.stderr).toContain('deleted');
      expect((await runCli(['namespaces'], configDir)).stdout).not.toContain('work');
    }
  });
});
