import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type FakeUpstream, isolateEnv, restoreEnv, startFakeUpstream } from './helpers.js';

/**
 * Child-process signal tests (spec section 6.8): the child runs the
 * TypeScript source directly via a resolve hook mapping the .js
 * specifiers used in src to their .ts files, with Node type
 * stripping. No build step is needed and the code under test is
 * exactly the source in this worktree.
 */

const LOADER = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith('.js') && context.parentURL?.includes('/src/')) {
    try {
      return await nextResolve(specifier.replace(/\\.js$/, '.ts'), context);
    } catch {
      // fall through to the default resolution
    }
  }
  return nextResolve(specifier, context);
}
`;

function childScript(entryUrl: string): string {
  return `
import { register } from 'node:module';
register('./loader.mjs', import.meta.url);
const { init } = await import(${JSON.stringify(entryUrl)});
const mode = process.argv[2];
const endpoint = process.argv[3];
const guard = init({ serviceName: 'example-service', endpoint, consoleLogs: false });
guard.logger.info('before signal');
if (mode === 'app-handler') {
  let calls = 0;
  process.on('SIGTERM', () => {
    calls += 1;
    process.stdout.write('app-handler:' + calls + '\\n');
    // Give spectro's flush a chance to land, then exit ourselves:
    // with an application handler present, the outcome is ours.
    setTimeout(() => process.exit(0), 600);
  });
}
process.stdout.write('ready\\n');
// Keep the event loop alive until the signal arrives.
setInterval(() => {}, 1000);
`;
}

interface ChildResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
}

async function runChild(mode: string, endpoint: string): Promise<ChildResult> {
  const dir = mkdtempSync(join(tmpdir(), 'spectro-signal-'));
  try {
    writeFileSync(join(dir, 'loader.mjs'), LOADER);
    const entryUrl = new URL('../../src/node/index.ts', import.meta.url).href;
    writeFileSync(join(dir, 'child.mjs'), childScript(entryUrl));
    // --experimental-strip-types: type stripping is unflagged only
    // from Node 22.18; the supported floor is 22.15, where the flag
    // is required (and harmless on newer Node).
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', join(dir, 'child.mjs'), mode, endpoint],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`child did not become ready; stdout=${stdout} stderr=${stderr}`));
      }, 15_000);
      child.stdout.on('data', () => {
        if (stdout.includes('ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error(`child exited before ready; stdout=${stdout} stderr=${stderr}`));
      });
    });
    child.kill('SIGTERM');
    const result = await new Promise<ChildResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`child did not exit after SIGTERM; stdout=${stdout} stderr=${stderr}`));
      }, 15_000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout });
      });
    });
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('node/signal-handling', () => {
  let upstream: FakeUpstream | undefined;

  beforeEach(() => {
    isolateEnv();
  });

  afterEach(async () => {
    restoreEnv();
    await upstream?.close();
    upstream = undefined;
  });

  it('app SIGTERM handler runs exactly once and decides the exit', async () => {
    upstream = await startFakeUpstream();
    const result = await runChild('app-handler', upstream.url);
    expect(result.code).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.stdout.match(/app-handler:/g)).toHaveLength(1);
    expect(result.stdout).toContain('app-handler:1');
    // Spectro flushed before the app exited.
    expect(upstream.logs().length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it('no app handler: flush, then terminate by the signal itself', async () => {
    upstream = await startFakeUpstream();
    const result = await runChild('no-handler', upstream.url);
    expect(result.code).toBeNull();
    expect(result.signal).toBe('SIGTERM');
    expect(upstream.logs().length).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
