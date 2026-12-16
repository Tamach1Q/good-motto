import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduledWeeklyDigest, checkDigestConfig } from '../src/jobs/scheduled.js';
import { createMemoryRepo, mockPosts, mockSummarize, mockPeople, MOCK_TEAM_ID } from '../src/jobs/mock.js';
import { digestApprovalHash, digestSourceFingerprint, targetWeek } from '../src/jobs/weeklyDigest.js';

const NOW = Date.parse('2026-11-02T00:00:00Z'); // 月曜 09:00 JST（cron 0 0 * * 1）
const [TANAKA, , SUZUKI, , ITO] = mockPeople.map(p => p.id);
const baseEnv = { DB: {}, ALLOWED_SLACK_TEAM_ID: MOCK_TEAM_ID, GEMINI_API_KEY: 'fake-key', GEMINI_MODEL: 'fake-model' };

function harness({ authTeam = MOCK_TEAM_ID, postMessage = 'ok', authFails = false, isBot = true } = {}) {
  const repo = createMemoryRepo({ posts: mockPosts(targetWeek(new Date(NOW))) });
  const calls = [];
  const logs = { info: [], error: [] };
  const fetch = async (url, init) => {
    const method = url.split('/').pop();
    calls.push({ method, body: JSON.parse(init.body), auth: init.headers.Authorization });
    if (method === 'auth.test') {
      if (authFails) return Response.json({ ok: false, error: 'invalid_auth' });
      return Response.json({ ok: true, team_id: authTeam, user_id: 'U00000BOT', ...(isBot ? { bot_id: 'B00000BOT' } : {}) });
    }
    if (method === 'conversations.open') return Response.json({ ok: true, channel: { id: 'D00000MOCK' } });
    if (method === 'chat.postMessage') {
      if (postMessage === 'throw') throw new Error('network down');
      return Response.json({ ok: true, channel: 'D00000MOCK', ts: '1.0' });
    }
    throw new Error(`unexpected ${url}`);
  };
  const geminiArgs = [];
  const scheduled = createScheduledWeeklyDigest({
    createRepository: db => { assert.equal(db, baseEnv.DB); return repo; },
    createGemini: args => { geminiArgs.push(args); return { summarize: mockSummarize }; },
    fetch,
    log: { info: m => logs.info.push(m), error: m => logs.error.push(m) },
  });
  const run = (env, event = { scheduledTime: NOW }) => scheduled(event, env, { waitUntil: () => {} });
  return { repo, calls, logs, geminiArgs, run, sent: () => calls.filter(c => c.method === 'chat.postMessage') };
}

test('requires backend factories to be injected', () => {
  assert.throws(() => createScheduledWeeklyDigest({}), /createRepository and createGemini/);
});

test('config check: dry-run is default, live modes need token, live-test needs explicit recipients', () => {
  assert.deepEqual(checkDigestConfig(baseEnv), { mode: 'dry-run', only: undefined });
  assert.deepEqual(checkDigestConfig({}).missing, ['DB', 'ALLOWED_SLACK_TEAM_ID', 'GEMINI_API_KEY', 'GEMINI_MODEL']);
  assert.deepEqual(checkDigestConfig({ ...baseEnv, DIGEST_MODE: 'live' }).missing, ['SLACK_BOT_TOKEN']);
  assert.deepEqual(checkDigestConfig({ ...baseEnv, DIGEST_MODE: 'live-test', SLACK_BOT_TOKEN: 'xoxb-fake' }).missing, ['DIGEST_ONLY_PERSON_IDS', 'DIGEST_APPROVED_DIGEST']);
  assert.equal(checkDigestConfig({ ...baseEnv, DIGEST_MODE: 'yolo' }).error, 'invalid_digest_mode');
  const [A, B] = [mockPeople[0].id, mockPeople[1].id];
  assert.equal(checkDigestConfig({
    ...baseEnv, DIGEST_MODE: 'live-test', SLACK_BOT_TOKEN: 'x',
    DIGEST_ONLY_PERSON_IDS: ` ${A} , ${B} `,
    DIGEST_APPROVED_DIGEST: JSON.stringify({ person_id: A, week: '2026-10-26', good: 'g', motto: 'm', source_sha256: '0'.repeat(64), sha256: '0'.repeat(64) }),
  }).error, 'invalid_digest_only_person_ids');
});

test('missing config skips without touching DB, Gemini or Slack', async () => {
  const h = harness();
  assert.deepEqual(await h.run({}), { skipped: 'missing_config' });
  assert.equal(h.calls.length, 0);
  assert.equal(h.geminiArgs.length, 0);
  assert.match(h.logs.error[0], /missing_config \(DB, ALLOWED_SLACK_TEAM_ID, GEMINI_API_KEY, GEMINI_MODEL\)/);
});

test('dry-run with token: checks auth.test, passes Gemini config, sends nothing, logs only counts', async () => {
  const h = harness();
  const summary = await h.run({ ...baseEnv, SLACK_BOT_TOKEN: 'xoxb-fake' });
  assert.deepEqual(h.calls.map(c => c.method), ['auth.test']);
  assert.deepEqual(h.geminiArgs[0].apiKey, 'fake-key');
  assert.equal(h.geminiArgs[0].model, 'fake-model');
  assert.equal(summary.dry_run, true);
  assert.equal(summary.counts.dry_run, 1);
  assert.deepEqual(h.repo.deliveries, {});
  const logged = h.logs.info.join('\n');
  assert.match(logged, /auth\.test ok is_bot=true team_match=true/);
  assert.doesNotMatch(logged, /xoxb|感謝|田中|U00000MOCK/);
});

test('live-test sends only to the listed person, once per week', async () => {
  const h = harness();
  const env = await liveTest(TANAKA);
  const first = await h.run(env);
  assert.deepEqual(first.counts, { sent: 1 });
  assert.equal(h.sent().length, 1);
  assert.equal(h.calls.find(c => c.method === 'conversations.open').body.users, mockPeople[0].slack_user_id);
  const second = await h.run(env);
  assert.deepEqual(second.counts, { 'skipped:already_sent': 1 });
  assert.equal(h.sent().length, 1);
});

test('live refuses to send when the bot token belongs to another workspace', async () => {
  const h = harness({ authTeam: 'T00OTHERWS' });
  assert.deepEqual(await h.run({ ...baseEnv, SLACK_BOT_TOKEN: 'xoxb-fake', DIGEST_MODE: 'live' }), { skipped: 'slack_team_mismatch' });
  assert.equal(h.sent().length, 0);
});

test('network failure during postMessage is recorded as unknown and not retried', async () => {
  const h = harness({ postMessage: 'throw' });
  const env = { ...baseEnv, SLACK_BOT_TOKEN: 'xoxb-fake', DIGEST_MODE: 'live' };
  assert.deepEqual((await h.run(env)).counts, { 'unknown:delivery_unknown': 1, 'held:insufficient_authors': 1, 'skipped:no_consent': 1, 'skipped:workspace_not_allowed': 1 });
  assert.equal((await h.run(env)).counts['skipped:previous_unknown'], 1);
  assert.equal(h.sent().length, 1);
});

test('an unexpected DB error aborts the run without throwing out of scheduled()', async () => {
  const logs = [];
  const scheduled = createScheduledWeeklyDigest({
    createRepository: () => ({ listPersonPosts: async () => { throw new Error('Database unavailable SELECT secret'); } }),
    createGemini: () => ({ summarize: mockSummarize }),
    fetch: async () => assert.fail('no network'),
    log: { info() {}, error: m => logs.push(m) },
  });
  await scheduled({ scheduledTime: NOW }, baseEnv, { waitUntil: () => {} });
  assert.deepEqual(logs, ['[weekly-digest] aborted: Error']);
});

// ---- Issue #20: 対象限定送信・誤設定・対象週の明示 ----

async function makeApprovedDigest(personId, weekKey = '2026-10-26', { good = '確認済みの良い点です。', motto = '' } = {}) {
  const posts = mockPosts(targetWeek(new Date(NOW)))
    .filter(p => p.target_type === 'person' && p.target_id === personId && p.author_person_id !== personId && p.sentiment === 'good');
  const recipient = mockPeople.find(p => p.id === personId);
  const sourceSha256 = await digestSourceFingerprint({ personId, weekKey, sides: ['good'], postsBySide: { good: posts }, recipient });
  const sha256 = await digestApprovalHash({ personId, weekKey, summary: { good, motto }, sourceSha256 });
  return JSON.stringify({ person_id: personId, week: weekKey, good, motto, source_sha256: sourceSha256, sha256 });
}

const liveTest = async (ids, { weekKey = '2026-10-26', approvedDigest } = {}) => ({
  ...baseEnv,
  SLACK_BOT_TOKEN: 'xoxb-fake',
  DIGEST_MODE: 'live-test',
  DIGEST_ONLY_PERSON_IDS: ids,
  DIGEST_APPROVED_DIGEST: approvedDigest ?? await makeApprovedDigest(ids.split(',')[0].trim() || TANAKA, weekKey),
});

test('#20 misconfiguration never sends and never touches DB, Gemini or Slack', async () => {
  const validApproved = await makeApprovedDigest(TANAKA);
  const tampered = JSON.stringify({ ...JSON.parse(validApproved), good: '承認後に書き換えた本文です。' });
  const cases = [
    [{ ...baseEnv, SLACK_BOT_TOKEN: 'xoxb-fake', DIGEST_MODE: 'LIVE' }, 'invalid_digest_mode'],
    [{ ...baseEnv, SLACK_BOT_TOKEN: 'xoxb-fake', DIGEST_MODE: 'live-test' }, 'missing_config'],
    [await liveTest(''), 'missing_config'],
    [await liveTest(' , ,'), 'missing_config'],
    [await liveTest('U00000MOCK1', { approvedDigest: validApproved }), 'invalid_digest_only_person_ids'],
    [await liveTest(`${TANAKA},*`, { approvedDigest: validApproved }), 'invalid_digest_only_person_ids'],
    [await liveTest(`${TANAKA},${SUZUKI}`, { approvedDigest: validApproved }), 'invalid_digest_only_person_ids'],
    [{ ...await liveTest(TANAKA), DIGEST_APPROVED_DIGEST: undefined }, 'missing_config'],
    [{ ...await liveTest(TANAKA), DIGEST_APPROVED_DIGEST: 'not-json' }, 'invalid_digest_approved_digest'],
    [{ ...await liveTest(TANAKA), DIGEST_APPROVED_DIGEST: await makeApprovedDigest(SUZUKI) }, 'approved_digest_mismatch'],
    [{ ...await liveTest(TANAKA), DIGEST_APPROVED_DIGEST: await makeApprovedDigest(TANAKA, '2026-10-19') }, 'approved_digest_mismatch'],
    [{ ...await liveTest(TANAKA), DIGEST_APPROVED_DIGEST: tampered }, 'approved_digest_mismatch'],
    [{ ...await liveTest(TANAKA), DIGEST_WEEK: '2026-10-27' }, 'invalid_digest_week'], // 火曜日
    [{ ...await liveTest(TANAKA), DIGEST_WEEK: '2026/10/26' }, 'invalid_digest_week'],
    [{ ...baseEnv, DIGEST_MODE: 'live' }, 'missing_config'], // Bot Tokenなし
  ];
  for (const [env, skipped] of cases) {
    const h = harness();
    assert.deepEqual(await h.run(env), { skipped }, JSON.stringify(env));
    assert.equal(h.calls.length, 0);
    assert.equal(h.geminiArgs.length, 0);
    assert.deepEqual(h.repo.deliveries, {});
  }
});

test('#20 live-test: bot of another workspace, non-bot token or auth failure sends nothing', async () => {
  const env = await liveTest(TANAKA);
  for (const [opts, skipped] of [[{ authTeam: 'T00OTHERWS' }, 'slack_team_mismatch'], [{ isBot: false }, 'slack_team_mismatch'], [{ authFails: true }, 'slack_auth_failed']]) {
    const h = harness(opts);
    assert.deepEqual(await h.run(env), { skipped });
    assert.equal(h.sent().length, 0);
    assert.equal(h.geminiArgs.length, 0);
  }
});

test('#20 live-test: allowlisted but not consented / other workspace person gets no DM', async () => {
  for (const [id, key] of [[SUZUKI, 'skipped:no_consent'], [ITO, 'skipped:workspace_not_allowed']]) {
    const h = harness();
    const report = await h.run(await liveTest(id));
    assert.deepEqual(report.counts, { [key]: 1 });
    assert.equal(h.sent().length, 0);
    assert.equal(h.geminiArgs.length, 0);
    assert.deepEqual(h.repo.deliveries, {});
  }
});

test('#20 live-test: sends exact approved digest without calling Gemini, and only to the allowlisted person', async () => {
  const h = harness();
  const approvedDigest = await makeApprovedDigest(TANAKA, '2026-10-26', {
    good: 'プレビューで確認した良い点の要約です。',
    motto: '',
  });
  const report = await h.run(await liveTest(TANAKA, { approvedDigest }));
  assert.equal(report.total, 1);
  assert.equal(h.geminiArgs.length, 0);
  assert.equal(h.sent().length, 1);
  assert.match(h.sent()[0].body.text, /プレビューで確認した良い点の要約です。/);
});

test('#20 DIGEST_WEEK re-runs a specific finished week without double sending', async () => {
  const h = harness();
  const env = { ...await liveTest(TANAKA), DIGEST_WEEK: '2026-10-26' };
  const later = { scheduledTime: Date.parse('2026-11-16T00:00:00Z') }; // 3週間後の実行でも指定週を処理する
  const scheduled = (event, e) => h.run(e, event);
  assert.deepEqual((await scheduled(later, env)).counts, { sent: 1 });
  assert.equal((await scheduled(later, env)).week, '2026-10-26');
  assert.deepEqual((await scheduled(later, env)).counts, { 'skipped:already_sent': 1 });
  assert.equal(h.sent().length, 1);
  assert.ok(h.logs.info.some(m => m.includes('week override DIGEST_WEEK=2026-10-26')));
});

test('#20 DIGEST_WEEK for an unfinished week is refused', async () => {
  const h = harness();
  assert.deepEqual(await h.run({ ...await liveTest(TANAKA, { weekKey: '2026-11-02' }), DIGEST_WEEK: '2026-11-02' }), { skipped: 'digest_week_not_finished' });
  assert.equal(h.calls.length, 0);
});

test('#20 live-test holds without sending if a source post is deleted after approval (even if >=3 authors remain)', async () => {
  const h = harness();
  const approvedDigest = await makeApprovedDigest(TANAKA, '2026-10-26');
  const origList = h.repo.listPersonPosts.bind(h.repo);
  // 承認後に元投稿の1件を変更しても、3人以上の閾値を満たしたまま再承認なしでは送信しない
  h.repo.listPersonPosts = async range => (await origList(range)).map((p, idx) =>
    idx === 0 ? { ...p, text: '承認後に変更された投稿内容' } : p);
  const report = await h.run(await liveTest(TANAKA, { approvedDigest }));
  assert.deepEqual(report.counts, { 'held:approved_source_changed': 1 });
  assert.equal(h.sent().length, 0);
  assert.equal(h.geminiArgs.length, 0);
});
