import { pathToFileURL } from 'node:url';

const STAGING_ORIGIN = 'https://good-motto-staging.tamach1q.workers.dev';
const REQUEST_TIMEOUT_MS = 10_000;

async function hasErrorCode(response, code) {
  try {
    return (await response.json())?.error?.code === code;
  } catch {
    return false;
  }
}

function isSlackLogin(response) {
  try {
    const url = new URL(response.headers.get('Location'));
    return url.origin === 'https://slack.com' &&
      url.pathname === '/openid/connect/authorize' &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

const CHECKS = [
  { path: '/', status: 200, expected: 'HTML',
    validate: response => /^text\/html(?:;|$)/i.test(response.headers.get('Content-Type') ?? '') },
  { path: '/api/v1/me', status: 401, expected: 'UNAUTHORIZED',
    validate: response => hasErrorCode(response, 'UNAUTHORIZED') },
  { path: '/api/v1/auth/slack/login', status: 302, expected: 'Slack OIDC redirect',
    validate: isSlackLogin },
  { path: '/api/v1/places/kitchen/counts', status: 401, expected: 'UNAUTHORIZED',
    validate: response => hasErrorCode(response, 'UNAUTHORIZED') },
];

// リダイレクト先・Cookie・応答本文は結果に含めない。認証情報も送らない。
export async function checkStagingHttp({ fetch: fetchImpl = globalThis.fetch } = {}) {
  const results = [];
  for (const { path, status, expected, validate } of CHECKS) {
    try {
      const response = await fetchImpl(STAGING_ORIGIN + path, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const ok = response.status === status && await validate(response);
      results.push({ path, expected: status + ' ' + expected, actual: response.status, ok });
      // HTMLやリダイレクト本文など、読み取らなかったストリームを解放する。
      if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
    } catch {
      results.push({ path, expected: status + ' ' + expected, actual: 'network error', ok: false });
    }
  }
  return results;
}

async function main() {
  const results = await checkStagingHttp();
  for (const result of results) {
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.path}: expected ${result.expected}, got ${result.actual}`);
  }
  console.log('This check does not verify real login, D1 writes, Gemini or Slack DM delivery.');
  process.exitCode = results.every(result => result.ok) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
