// Run context passed through every operation: dry-run flag, clock, logger and
// injectable process/network functions (so tests can prove nothing external runs).
import { spawn } from 'node:child_process';

export interface Ctx {
  /** Dry-run: paid/publishing endpoints are never called; Claude, TTS and YouTube are mocked. */
  dryRun: boolean;
  /** Non-interactive confirmation for prompts that would otherwise ask. */
  yes: boolean;
  now(): Date;
  log(msg: string): void;
  spawn: typeof spawn;
  fetch: typeof fetch;
}

export function makeCtx(over: Partial<Ctx> = {}): Ctx {
  return {
    dryRun: false,
    yes: false,
    now: () => new Date(),
    log: (m) => console.log(m),
    spawn,
    fetch: (...a) => fetch(...a),
    ...over,
  };
}
