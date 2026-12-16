import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePreviewArgs, previewDigest } from '../scripts/digest-preview.mjs';
import { mockPeople, mockPosts, mockSummarize, MOCK_TEAM_ID } from '../src/jobs/mock.js';
import { digestApprovalHash, weekFromKey } from '../src/jobs/weeklyDigest.js';

const week = weekFromKey('2026-10-26');
const now = new Date('2026-12-09T00:00:00Z');
const TANAKA = mockPeople[0].id;

function fakeD1({ deliveries = [] } = {}) {
  const sql = [];
  const query = async statement => {
    sql.push(statement);
    assert.match(statement, /^\s*SELECT /, 'preview must only read');
    if (statement.includes('FROM people')) return mockPeople;
    if (statement.includes('FROM posts')) return mockPosts(week);
    if (statement.includes('FROM slack_digest_deliveries')) return deliveries;
    throw new Error(`unexpected ${statement}`);
  };
  return { sql, query };
}

test('#20 preview reads the chosen week from D1 and never writes or sends', async () => {
  const d1 = fakeD1();
  const report = await previewDigest({ query: d1.query, allowedTeamId: MOCK_TEAM_ID, summarize: mockSummarize, weekKey: '2026-10-26', now });
  assert.equal(report.week, '2026-10-26');
  assert.equal(report.dry_run, true);
  assert.equal(d1.sql.length, 3);
  assert.ok(d1.sql[1].includes(`created_at >= '${week.from.toISOString()}'`) && d1.sql[1].includes(`created_at < '${week.to.toISOString()}'`));
  assert.ok(d1.sql[2].includes("week_key = '2026-10-26'"));
  const tanaka = report.results.find(r => r.person_id === TANAKA);
  assert.equal(tanaka.status, 'dry_run');
  assert.match(tanaka.preview, /Good: /);
  assert.equal(tanaka.approval.person_id, TANAKA);
  assert.equal(tanaka.approval.week, '2026-10-26');
  assert.match(tanaka.approval.source_sha256, /^[0-9a-f]{64}$/);
  assert.equal(
    tanaka.approval.sha256,
    await digestApprovalHash({
      personId: TANAKA, weekKey: '2026-10-26', summary: tanaka.approval, sourceSha256: tanaka.approval.source_sha256,
    }),
  );
});

test('#20 preview shows held reasons and existing delivery records (sent / unknown) without re-sending', async () => {
  const d1 = fakeD1({ deliveries: [{ person_id: TANAKA, status: 'unknown', attempts: 1, error: 'delivery_unknown' }] });
  const report = await previewDigest({ query: d1.query, allowedTeamId: MOCK_TEAM_ID, summarize: mockSummarize, weekKey: '2026-10-26', now });
  assert.equal(report.results.find(r => r.person_id === TANAKA).reason, 'previous_unknown');
  assert.equal(report.results.find(r => r.person_id === mockPeople[1].id).reason, 'insufficient_authors');
  assert.deepEqual(report.deliveries.map(d => d.status), ['unknown']);
});

test('#20 preview refuses invalid or unfinished weeks before reading D1', async () => {
  for (const weekKey of ['2026-10-27', '2026-12-07']) {
    const d1 = fakeD1();
    await assert.rejects(previewDigest({ query: d1.query, allowedTeamId: MOCK_TEAM_ID, summarize: mockSummarize, weekKey, now }));
    assert.equal(d1.sql.length, 0);
  }
});

test('#20 parsePreviewArgs is fail-closed for missing values, invalid flags, and unknown args', () => {
  assert.deepEqual(
    parsePreviewArgs(['--db=staging', '--week=2026-10-26', `--only=${TANAKA}`, '--gemini', '--show']),
    { db: 'staging', week: '2026-10-26', only: [TANAKA], gemini: true, show: true },
  );
  const badArgvs = [
    [],
    ['--db=prod'],
    ['--db'],
    ['--db='],
    ['--db=local', '--only'],
    ['--db=local', '--only='],
    ['--db=local', '--only= , '],
    ['--db=local', `--only=${TANAKA},`],
    ['--db=local', '--only=U00000MOCK1'],
    ['--db=local', '--week'],
    ['--db=local', '--week=2026-10-27'],
    ['--db=local', '--gemini=true'],
    ['--db=local', '--show=1'],
    ['--db=local', '--unknown'],
    ['--db=local', 'positional'],
  ];
  for (const argv of badArgvs) {
    assert.throws(() => parsePreviewArgs(argv), JSON.stringify(argv));
  }
});
