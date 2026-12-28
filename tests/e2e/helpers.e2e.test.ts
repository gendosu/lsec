import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTmpConfigDir, createTmpConfigDir, runCli } from './helpers.js';

let configDir: string;

beforeEach(() => {
  configDir = createTmpConfigDir();
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTmpConfigDir(configDir);
});

describe('e2e helpers', () => {
  it('親の lsec:// 参照は子に引き継がず、extraEnv の参照は渡す', async () => {
    vi.stubEnv('LSEC_E2E_INHERITED_REF', 'lsec://global/not_registered');
    vi.stubEnv('LSEC_E2E_INHERITED_PLAIN', 'plain');
    expect((await runCli(['set', 'token', '--stdin'], configDir, 'dummy-value')).exitCode).toBe(0);
    const script = `console.log(JSON.stringify([
      process.env.LSEC_E2E_INHERITED_REF ?? null,
      process.env.LSEC_E2E_INHERITED_PLAIN,
      process.env.EXPLICIT_REF,
    ]))`;

    const result = await runCli(['run', '--', process.execPath, '-e', script], configDir, undefined, {
      EXPLICIT_REF: 'lsec://global/token',
    });

    expect(result).toEqual({ stdout: '[null,"plain","dummy-value"]\n', stderr: '', exitCode: 0 });
  });
});
