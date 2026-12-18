// The single gateway for outbound HTTP. Dry-run blocks every call here, which is
// how "no paid or publishing calls in dry-run" is enforced (and tested).
import type { Ctx } from './context.ts';

export class DryRunViolation extends Error {}
export class HttpError extends Error {
  status: number;
  body: string;
  constructor(label: string, status: number, body: string) {
    super(`${label}: HTTP ${status} ${redact(body).slice(0, 600)}`);
    this.status = status;
    this.body = body;
  }
}

export function redact(s: string): string {
  return s
    .replace(/(Bearer\s+)[\w.\-~+/]+=*/gi, '$1[redacted]')
    .replace(/("?(access_token|refresh_token|client_secret|xi-api-key|api_key)"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1[redacted]');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RequestOpts {
  /** Human label for logs/errors, e.g. "ElevenLabs TTS". */
  label: string;
  /** Retries for 429/5xx/network errors. Use 0 for non-idempotent calls. */
  retries?: number;
}

export async function request(ctx: Ctx, url: string, init: RequestInit, opts: RequestOpts): Promise<Response> {
  if (ctx.dryRun) throw new DryRunViolation(`dry-run: blocked ${opts.label} call to ${new URL(url).host}`);
  const max = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await ctx.fetch(url, init);
    } catch (e) {
      if (attempt >= max) throw new Error(`${opts.label}: network error: ${(e as Error).message}`);
      await sleep(Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < max) {
      const ra = Number(res.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) * 1000 : Math.min(30_000, 1000 * 2 ** attempt));
      continue;
    }
    return res;
  }
}

export async function requestJson<T>(ctx: Ctx, url: string, init: RequestInit, opts: RequestOpts): Promise<T> {
  const res = await request(ctx, url, init, opts);
  const text = await res.text();
  if (!res.ok) throw new HttpError(opts.label, res.status, text);
  return (text ? JSON.parse(text) : {}) as T;
}
