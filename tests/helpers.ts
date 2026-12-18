// Test helpers: an isolated framework root per test file, and fakes for fetch/spawn.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { REPO_ROOT, defaultChannel, deepMerge } from '../src/config.ts';
import { makeCtx, type Ctx } from '../src/context.ts';
import { writeJson } from '../src/storage.ts';
import type { ChannelConfig } from '../src/types.ts';

/** Creates a temp framework root (channels/, animation-skills/, examples/, factory.json) and points YF_ROOT at it. */
export function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yf-test-'));
  for (const d of ['animation-skills', 'examples', path.join('channels', '_template')]) fs.cpSync(path.join(REPO_ROOT, d), path.join(dir, d), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'factory.json'), path.join(dir, 'factory.json'));
  process.env.YF_ROOT = dir;
  delete process.env.YF_DATA_DIR;
  process.env.YF_SECRETS_DIR = path.join(dir, '_secrets');
  return dir;
}

export function addChannel(id: string, over: Record<string, unknown> = {}): ChannelConfig {
  const c = deepMerge(defaultChannel(id, `Test ${id}`), { formats: { shorts: { targetSeconds: [10, 120] } }, ...over }) as ChannelConfig;
  const dir = path.join(process.env.YF_ROOT!, 'channels', id);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  writeJson(path.join(dir, 'channel.json'), c);
  for (const f of ['brand.md', 'content-strategy.md', 'learned-strategy.md']) fs.copyFileSync(path.join(process.env.YF_ROOT!, 'channels', '_template', f), path.join(dir, f));
  return c;
}

export function setFactory(over: Record<string, unknown>): void {
  const f = path.join(process.env.YF_ROOT!, 'factory.json');
  writeJson(f, deepMerge(JSON.parse(fs.readFileSync(f, 'utf8')), over));
}

export interface Counters { fetch: number; spawn: number }

/** A ctx whose fetch/spawn throw if used (dry-run tests count them). */
export function guardedCtx(over: Partial<Ctx> = {}, counters: Counters = { fetch: 0, spawn: 0 }): Ctx {
  return makeCtx({
    log: () => {},
    fetch: (async () => { counters.fetch++; throw new Error('network must not be used in this test'); }) as typeof fetch,
    spawn: ((..._a: unknown[]) => { counters.spawn++; throw new Error('spawn must not be used in this test'); }) as unknown as Ctx['spawn'],
    ...over,
  });
}

/** Fake `claude` child process that prints the given JSON result. */
export function fakeClaudeSpawn(result: Record<string, unknown>, exitCode = 0, onSpawn?: (args: string[], env: NodeJS.ProcessEnv) => void): Ctx['spawn'] {
  return ((_cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    onSpawn?.(args, opts.env);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: () => void };
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.kill = () => {};
    setImmediate(() => { child.stdout.end(JSON.stringify(result)); child.stderr.end(); setImmediate(() => child.emit('close', exitCode)); });
    return child;
  }) as unknown as Ctx['spawn'];
}

export function fixedNow(iso: string): () => Date { return () => new Date(iso); }

export interface FakeRes { status: number; body?: unknown; headers?: Record<string, string> }
/** Scripted fetch: each call consumes the next matching handler result; records calls. */
export function scriptedFetch(handlers: ((url: string, init: RequestInit) => FakeRes | null)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    for (const h of handlers) {
      const r = h(url, init);
      if (r) return new Response(r.body === undefined ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers });
    }
    throw new Error(`unexpected fetch ${init.method ?? 'GET'} ${url}`);
  }) as typeof fetch;
  return { fn, calls };
}
