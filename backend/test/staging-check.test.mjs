import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkStagingHttp } from '../scripts/check-staging.mjs';

const ORIGIN = 'https://good-motto-staging.tamach1q.workers.dev';

function unauthorized() {
  return Response.json({ error: { code: 'UNAUTHORIZED', message: 'mock' } }, { status: 401 });
}

function okResponse(path) {
  if (path === '/') return new Response('<html></html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (path === '/api/v1/auth/slack/login') return new Response(null, {
    status: 302,
    headers: { Location: 'https://slack.com/openid/connect/authorize?state=fake-state',
      'Set-Cookie': 'fake-cookie=secret' },
  });
  return unauthorized();
}

test('Staging probe checks four expected responses without following redirects or logging secrets', async () => {
  const calls = [];
  const results = await checkStagingHttp({ fetch: async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, ORIGIN);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(parsed.pathname);
    return okResponse(parsed.pathname);
  } });
  assert.deepEqual(calls, ['/', '/api/v1/me', '/api/v1/auth/slack/login', '/api/v1/places/kitchen/counts']);
  assert.ok(results.every(result => result.ok));
  assert.doesNotMatch(JSON.stringify(results), /fake-state|fake-cookie|secret/);
});

test('Staging probe rejects a placeholder, unexpected redirect, wrong JSON and network failure', async () => {
  const results = await checkStagingHttp({ fetch: async url => {
    switch (new URL(url).pathname) {
      case '/': return new Response('placeholder');
      case '/api/v1/me': return Response.json({ error: { code: 'WRONG' } }, { status: 401 });
      case '/api/v1/auth/slack/login': return new Response(null, {
        status: 302, headers: { Location: 'https://slack.com.evil.example/openid/connect/authorize' },
      });
      default: throw new Error('private detail');
    }
  } });
  assert.equal(results.length, 4);
  assert.ok(results.every(result => !result.ok));
  assert.equal(results[3].actual, 'network error');
  assert.doesNotMatch(JSON.stringify(results), /private detail|evil.example/);
});

test('Staging probe reports service unavailable and malformed JSON as failures', async () => {
  const results = await checkStagingHttp({ fetch: async url => {
    const path = new URL(url).pathname;
    if (path === '/api/v1/me') return new Response('invalid JSON', { status: 401 });
    if (path === '/api/v1/places/kitchen/counts') return new Response(null, { status: 503 });
    return okResponse(path);
  } });
  assert.deepEqual(results.map(result => result.ok), [true, false, true, false]);
  assert.equal(results[3].actual, 503);
});
