import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, defaultChannel } from '../src/config.ts';
import { charsToWords } from '../src/elevenlabs.ts';
import { checkClaims, evaluate } from '../src/mathcheck.ts';
import { wordsToSrt } from '../src/media.ts';
import { sceneTimings, validateScriptOutputs } from '../src/pipeline.ts';

test('mathcheck evaluates safely', () => {
  assert.equal(evaluate('97 * 96'), 9312);
  assert.equal(evaluate('23 × 11'), 253);
  assert.equal(evaluate('sqrt(0.0081)'), 0.09);
  assert.equal(evaluate('√81 + 2^3'), 17);
  assert.equal(evaluate('-(4 - 10) / 3'), 2);
  assert.equal(evaluate('8 ÷ 2 * (2 + 2)'), 16);
  assert.equal(evaluate('5!'), 120);
  assert.equal(evaluate('50%'), 0.5);
  assert.throws(() => evaluate('process.exit(1)'));
  assert.throws(() => evaluate('1/0'), /division by zero/);
  const r = checkClaims([{ claim: 'ok', expr: '87*11', expected: 957 }, { claim: 'wrong', expr: '87*11', expected: 967 }, { claim: 'rounded', expr: '0.09/0.0081', expected: 11.1, tolerance: 0.02 }]);
  assert.deepEqual(r.map((x) => x.ok), [true, false, true]);
});

test('character alignment -> words, punctuation attached', () => {
  const text = 'Hi, 23 apples.';
  const chars = [...text];
  const words = charsToWords({ characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.1), character_end_times_seconds: chars.map((_, i) => i * 0.1 + 0.1) });
  assert.deepEqual(words.map((w) => w.w), ['Hi,', '23', 'apples.']);
  assert.equal(words[1].s, 0.4);
  assert.equal(words[1].e, 0.6);
  assert.equal(words[2].e, 1.4);
});

test('SRT is phrase-level and ordered', () => {
  const srt = wordsToSrt([{ w: 'One', s: 0, e: 0.3 }, { w: 'two.', s: 0.3, e: 0.6 }, { w: 'Three', s: 1, e: 1.3 }]);
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:00,600\nOne two\.\n\n2\n00:00:01,000 --> 00:00:01,300\nThree\n$/);
});

test('sample script outputs validate; bad scripts are rejected with reasons', () => {
  const ch = defaultChannel('x');
  ch.formats.shorts.targetSeconds = [20, 70];
  const sample = path.join(REPO_ROOT, 'examples', 'sample');
  assert.deepEqual(validateScriptOutputs(sample, ch, 'shorts').errors, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yf-script-'));
  fs.cpSync(sample, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'script.txt'), '# Intro\n[boom]\nSCENE 1: zoom in\nCan you multiply 23 by 11?');
  fs.writeFileSync(path.join(dir, 'claims.json'), JSON.stringify([{ claim: 'x', expr: '23*11', expected: 252 }]));
  const errs = validateScriptOutputs(dir, ch, 'shorts').errors.join('\n');
  assert.match(errs, /markdown headings/);
  assert.match(errs, /bracketed/);
  assert.match(errs, /stage\/animation directions/);
  assert.match(errs, /word for word/);
  assert.match(errs, /claim failed verification/);
});

test('scene timings follow the real word timings', () => {
  const words = 'a b c d e'.split(' ').map((w, i) => ({ w, s: i, e: i + 0.5 }));
  const t = sceneTimings({ scenes: [{ id: '1', narration: 'a b', visual: '' }, { id: '2', narration: 'c d e', visual: '' }] }, words);
  assert.deepEqual(t.map((x) => [x.start, x.end]), [[0, 2], [2, 5.1]]);
});
