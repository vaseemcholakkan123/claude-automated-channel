import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, REPO_ROOT, defaultChannel, deepMerge, loadChannel, validateChannel } from '../src/config.ts';
import type { ChannelConfig } from '../src/types.ts';
import { addChannel, tempRoot } from './helpers.ts';

tempRoot();
const withOver = (over: Record<string, unknown>) => deepMerge(defaultChannel('abc'), over) as ChannelConfig;

test('defaults are safe: disabled, private, schedules off, approvals on', () => {
  const c = defaultChannel('abc');
  assert.equal(c.enabled, false);
  assert.equal(c.youtube.publishingMode, 'private');
  assert.equal(c.youtube.allowPublicPublishing, false);
  assert.equal(c.schedule.development.enabled || c.schedule.publishing.enabled || c.schedule.analysis.enabled, false);
  assert.deepEqual(c.approval, { script: true, video: true });
  assert.deepEqual(validateChannel(c).errors, []);
});

test('bundled channels validate (professor-zog, demo)', () => {
  for (const id of ['professor-zog', 'demo']) {
    const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'channels', id, 'channel.json'), 'utf8'));
    assert.deepEqual(validateChannel(deepMerge(defaultChannel(id), raw) as ChannelConfig, { expectedId: id }).errors, [], id);
  }
});

test('understandable errors for bad values', () => {
  const errs = validateChannel(withOver({
    timezone: 'Mars/Olympus', youtube: { publishingMode: 'public', channelId: 'nope' },
    schedule: { development: { enabled: true, shorts: { days: ['funday'], time: '25:00', count: 0 } } },
    formats: { shorts: { fps: 29, targetSeconds: [30, 200] } },
  })).errors.join('\n');
  assert.match(errs, /timezone: "Mars\/Olympus" is not an IANA timezone/);
  assert.match(errs, /makes videos public; set youtube.allowPublicPublishing/);
  assert.match(errs, /youtube.channelId: "nope"/);
  assert.match(errs, /schedule.development.shorts.days/);
  assert.match(errs, /must be HH:MM/);
  assert.match(errs, /count: integer 1-10/);
  assert.match(errs, /fps: one of/);
  assert.match(errs, /Shorts cannot exceed 180 s/);
});

test('publishing enabled without a connected channel is an error', () => {
  const errs = validateChannel(withOver({ schedule: { publishing: { enabled: true } } })).errors;
  assert.ok(errs.some((e) => e.includes('youtube.channelId is empty')));
});

test('loadChannel reports id/folder mismatch and missing animation skill', () => {
  addChannel('good');
  assert.equal(loadChannel('good', { checkSkill: true }).id, 'good');
  addChannel('bad', { id: 'other', animationSkill: 'nope' });
  assert.throws(() => loadChannel('bad', { checkSkill: true }), (e: unknown) => e instanceof ConfigError && /does not match its folder/.test(e.message) && /animation-skills\/nope/.test(e.message));
  assert.throws(() => loadChannel('missing'), /channel.json not found|not found/);
});
