import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localToUtc, parsePublishTime, slotsBetween } from '../src/time.ts';

test('local -> UTC respects the timezone (Asia/Kolkata = UTC+5:30)', () => {
  assert.equal(localToUtc('2026-12-19', '08:00', 'Asia/Kolkata').toISOString(), '2026-12-19T02:30:00.000Z');
  assert.equal(localToUtc('2026-12-19', '08:00', 'UTC').toISOString(), '2026-12-19T08:00:00.000Z');
});

test('DST: New York winter/summer offsets, spring-forward gap moves forward, fall-back picks first', () => {
  assert.equal(localToUtc('2026-01-15', '09:00', 'America/New_York').toISOString(), '2026-01-15T14:00:00.000Z');
  assert.equal(localToUtc('2026-07-15', '09:00', 'America/New_York').toISOString(), '2026-07-15T13:00:00.000Z');
  // 2026-03-08 02:30 does not exist in New York -> 03:30 EDT (07:30Z)
  assert.equal(localToUtc('2026-03-08', '02:30', 'America/New_York').toISOString(), '2026-03-08T07:30:00.000Z');
  // 2026-11-01 01:30 happens twice -> first (EDT, 05:30Z)
  assert.equal(localToUtc('2026-11-01', '01:30', 'America/New_York').toISOString(), '2026-11-01T05:30:00.000Z');
});

test('slotsBetween: weekday filtering in the channel timezone and stable keys', () => {
  // 2026-12-21 is a Monday. 06:00 Kolkata = 00:30Z
  const s = slotsBetween('develop:shorts', ['mon', 'wed'], ['06:00'], 'Asia/Kolkata', new Date('2026-12-20T00:00:00Z'), new Date('2026-12-27T00:00:00Z'));
  assert.deepEqual(s.map((x) => x.key), ['develop:shorts:2026-12-21T06:00', 'develop:shorts:2026-12-23T06:00']);
  assert.equal(s[0].at.toISOString(), '2026-12-21T00:30:00.000Z');
  // late evening local Sunday in Kolkata is still Sunday even though UTC differs
  const t = slotsBetween('p', ['sun'], ['23:30'], 'Asia/Kolkata', new Date('2026-12-20T00:00:00Z'), new Date('2026-12-21T00:00:00Z'));
  assert.equal(t[0].at.toISOString(), '2026-12-20T18:00:00.000Z');
});

test('parsePublishTime: local strings use the channel timezone; ISO needs an offset', () => {
  assert.equal(parsePublishTime('2026-12-25 09:00', 'Asia/Kolkata').toISOString(), '2026-12-25T03:30:00.000Z');
  assert.equal(parsePublishTime('2026-12-25T09:00:00Z', 'Asia/Kolkata').toISOString(), '2026-12-25T09:00:00.000Z');
  assert.throws(() => parsePublishTime('2026-12-25T09:00:00', 'UTC'), /cannot parse/);
  assert.throws(() => parsePublishTime('tomorrow', 'UTC'), /cannot parse/);
});
