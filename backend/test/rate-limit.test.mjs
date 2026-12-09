import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../src/index.mjs';
import { hashToken } from '../src/auth/tokens.mjs';
import { RATE_LIMIT_BINDINGS, rateLimitStatus } from '../src/api/rate-limit.mjs';
import { createD1 } from './helpers/d1.mjs';
import { productionApp } from './helpers/integration.mjs';

const BINDINGS = RATE_LIMIT_BINDINGS;

function fakeLimiter(limit) {
  const counts = new Map();
  return {
    counts,
    async limit({ key }) {
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return { success: count <= limit };
    },
  };
}

test('rate limiter isolates keys and bindings; production fails closed', async () => {
  const login = fakeLimiter(1);
  const people = fakeLimiter(1);
  const env = { ENV: 'staging', [BINDINGS.login]: login, [BINDINGS.people]: people };
  assert.equal(await rateLimitStatus(env, BINDINGS.login, 'a'), null);
  assert.equal(await rateLimitStatus(env, BINDINGS.login, 'a'), 429);
  assert.equal(await rateLimitStatus(env, BINDINGS.login, 'b'), null);
  assert.equal(await rateLimitStatus(env, BINDINGS.people, 'a'), null);
  assert.equal(await rateLimitStatus(env, BINDINGS.analyze, 'a'), 503);
  assert.equal(await rateLimitStatus(env, BINDINGS.login, null), 503);
  assert.equal(await rateLimitStatus({ ENV: 'development' }, BINDINGS.login, null), null);
  assert.equal(await rateLimitStatus({ ...env, RATE_LIMIT_MODE: 'off' }, BINDINGS.login, null), null);
  assert.equal(await rateLimitStatus({ ...env, RATE_LIMIT_MODE: 'typo' }, BINDINGS.login, 'a'), 503);
  for (const binding of [{ limit: async () => ({}) }, { limit: async () => { throw new Error('unavailable'); } }]) {
    assert.equal(await rateLimitStatus({ ...env, [BINDINGS.login]: binding }, BINDINGS.login, 'a'), 503);
  }
});

test('login throttling precedes D1 and does not trust X-Forwarded-For', async () => {
  const limiter = fakeLimiter(0);
  const env = {
    ENV: 'staging', SLACK_CLIENT_ID: 'fake-client', SLACK_CLIENT_SECRET: 'fake-secret',
    SLACK_REDIRECT_URI: 'https://gm.example/api/v1/auth/slack/callback',
    ALLOWED_ORIGIN: 'https://gm.example', ALLOWED_SLACK_TEAM_ID: 'FAKE_TEAM',
    [BINDINGS.login]: limiter,
    DB: { prepare() { assert.fail('limited request must not access D1'); } },
  };
  const app = createApp({ fetch: () => assert.fail('external request') });
  const url = 'https://gm.example/api/v1/auth/slack/login';
  const denied = await app.request(url, { headers: {
    'CF-Connecting-IP': '192.0.2.1', 'X-Forwarded-For': '192.0.2.2',
  } }, env);
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('Retry-After'), '60');
  assert.equal(denied.headers.get('Set-Cookie'), null);
  assert.equal((await denied.json()).error.code, 'RATE_LIMITED');
  const deniedHead = await app.request(url, { method: 'HEAD', headers: {
    'CF-Connecting-IP': '192.0.2.1',
  } }, env);
  assert.equal(deniedHead.status, 429);
  assert.equal(deniedHead.headers.get('Set-Cookie'), null);
  assert.deepEqual([...limiter.counts.keys()], [await hashToken('192.0.2.1')]);
  assert.equal((await app.request(url, { headers: { 'X-Forwarded-For': '192.0.2.2' } }, env)).status, 503);
});

test('authenticated limits block side effects and preserve auth and independent routes', async t => {
  const db = await createD1(t);
  const f = await productionApp(db);
  const cookie = await f.login();
  const me = await (await f.request('/me', { cookie })).json();
  const post = { text: '架空の投稿', sentiment: 'good', target_type: 'place', target_id: 'kitchen' };
  const postRequest = { method: 'POST', cookie, body: post };
  const analyzeRequest = { method: 'POST', cookie, body: { text: post.text } };

  const analyze = fakeLimiter(1);
  const save = fakeLimiter(1);
  const people = fakeLimiter(1);
  Object.assign(f.env, {
    [BINDINGS.analyze]: analyze, [BINDINGS.post]: save, [BINDINGS.people]: people,
  });
  assert.equal((await f.request('/posts/analyze', analyzeRequest)).status, 403);
  assert.equal(analyze.counts.size, 0);
  assert.equal((await f.request('/posts', { ...postRequest, cookie: undefined })).status, 401);
  assert.equal(save.counts.size, 0);
  assert.equal((await f.request('/me/preferences', { method: 'PATCH', cookie,
    body: { terms_accepted: true, feedback_opt_in: false } })).status, 200);

  assert.equal((await f.request('/posts/analyze', analyzeRequest)).status, 200);
  assert.equal((await f.request('/posts/analyze', analyzeRequest)).status, 429);
  const before = (await db.prepare('SELECT COUNT(*) AS n FROM posts').first()).n;
  assert.equal((await f.request('/posts', postRequest)).status, 201);
  assert.equal((await f.request('/posts', postRequest)).status, 429);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM posts').first()).n, before + 1);
  assert.equal((await f.request('/people?query=架空', { cookie })).status, 200);
  assert.equal((await f.request('/people?query=架空', { cookie })).status, 429);
  for (const limiter of [analyze, save, people]) {
    assert.deepEqual([...limiter.counts.keys()], [me.person_id]);
  }
  assert.equal((await f.request('/places', { cookie })).status, 200);
  assert.equal((await f.request('/auth/logout', { method: 'POST', cookie })).status, 204);
});
