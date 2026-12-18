import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { claudeEnv, permPath } from '../src/claude.ts';
import { channelDir, root } from '../src/config.ts';
import { cloneChannel } from '../src/setup.ts';
import { readJson } from '../src/storage.ts';
import type { ChannelConfig } from '../src/types.ts';
import { tokenFile } from '../src/youtube.ts';
import { addChannel, tempRoot } from './helpers.ts';

tempRoot();

test('each channel has its own token file, outside the repository', () => {
  const a = tokenFile('chan-a'), b = tokenFile('chan-b');
  assert.notEqual(a, b);
  assert.ok(a.includes(`${path.sep}chan-a${path.sep}`));
  delete process.env.YF_SECRETS_DIR;
  assert.ok(!tokenFile('chan-a').startsWith(root()), 'default secrets dir is not inside the repo');
});

test('clone copies config/brand/assets but never credentials, private assets, analytics, videos or the YouTube id', () => {
  addChannel('src-ch', { enabled: true, youtube: { channelId: 'UCabcdefghijklmnopqrstuv', publishingMode: 'scheduled', allowPublicPublishing: true }, schedule: { analysis: { enabled: true } } });
  const src = channelDir('src-ch');
  fs.writeFileSync(path.join(src, 'assets', 'logo.png'), 'x');
  fs.mkdirSync(path.join(src, 'assets', 'private'));
  fs.writeFileSync(path.join(src, 'assets', 'private', 'secret.txt'), 'x');
  fs.writeFileSync(path.join(src, 'token.json'), '{"refresh_token":"x"}');
  fs.writeFileSync(path.join(src, 'learned-strategy.md'), '# Learned\n<!-- strategy-version: 9 -->\n- source channel finding');
  const c = cloneChannel('src-ch', 'dst-ch', 'Copy');
  const dst = channelDir('dst-ch');
  assert.ok(fs.existsSync(path.join(dst, 'assets', 'logo.png')));
  assert.ok(!fs.existsSync(path.join(dst, 'assets', 'private')));
  assert.ok(!fs.existsSync(path.join(dst, 'token.json')));
  assert.doesNotMatch(fs.readFileSync(path.join(dst, 'learned-strategy.md'), 'utf8'), /source channel finding/);
  const saved = readJson<ChannelConfig>(path.join(dst, 'channel.json'));
  for (const x of [c, saved]) {
    assert.equal(x.id, 'dst-ch');
    assert.equal(x.enabled, false);
    assert.equal(x.youtube.channelId, '');
    assert.equal(x.youtube.publishingMode, 'private');
    assert.equal(x.youtube.allowPublicPublishing, false);
    assert.equal(x.schedule.analysis.enabled, false);
  }
});

test('Claude never receives provider credentials; subscription mode strips ANTHROPIC_API_KEY', () => {
  const base = { PATH: '/bin', HOME: '/h', ELEVENLABS_API_KEY: 'e', GOOGLE_CLIENT_SECRET: 'g', GOOGLE_CLIENT_ID: 'i', ANTHROPIC_API_KEY: 'a', YF_SECRETS_DIR: '/s' };
  const sub = claudeEnv(base, 'subscription');
  assert.deepEqual(Object.keys(sub).sort(), ['HOME', 'PATH']);
  const key = claudeEnv(base, 'api-key');
  assert.equal(key.ANTHROPIC_API_KEY, 'a');
  assert.equal(key.ELEVENLABS_API_KEY, undefined);
});

test('write permission paths are scoped to the job directory', () => {
  assert.equal(permPath(path.join(root(), 'data', 'c', 'videos', 'j')), './data/c/videos/j/**');
  assert.equal(permPath('/elsewhere/proj'), '//elsewhere/proj/**');
});
