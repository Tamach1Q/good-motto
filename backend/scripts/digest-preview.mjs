// Issue #20: 週次DMの送信前プレビュー（担当者の手元の端末だけで確認する）。
//
//   cd backend
//   node --env-file=../.env scripts/digest-preview.mjs --db=staging [--week=2026-11-30] [--only=<people.id>,...] [--gemini] [--show]
//   node --env-file=../.env scripts/digest-preview.mjs --db=local   …ローカルD1（開発用シード）で試す
//
// - D1 は `wrangler d1 execute --json` で読み取りだけ行う。Staging を読むには、その Cloudflare アカウントに
//   wrangler login 済みであること（＝D1 を読む権限を持つ担当者だけが実行できる）。
// - 送信・送信履歴の書き込み・Slack への通信は一切しない（常に dry-run）。公開APIや Worker のログは使わない。
// - 既定では status / reason / 人数だけを表示する。要約本文は --show を付けたときだけ表示する。
//   本文は架空の投稿から作ったものでも、Issue・PR・チャット・ログに貼らない。
// - --gemini を付けると実 Gemini で要約する（.env の GEMINI_API_KEY / GEMINI_MODEL）。付けなければダミー要約。
// - ALLOWED_SLACK_TEAM_ID は .env から読む（値は表示しない）。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { digestApprovalHash, runWeeklyDigest, targetWeek, weekFromKey } from '../src/jobs/weeklyDigest.js';
import { createMemoryRepo, mockSummarize } from '../src/jobs/mock.js';
import { createGemini } from '../src/ai/gemini.mjs';

const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const backendDir = fileURLToPath(new URL('..', import.meta.url));

/** wrangler で D1 に SELECT を1つ実行し、行の配列を返す。 */
export function wranglerRunner(db) {
  const target = db === 'staging' ? ['--env', 'staging', '--remote'] : ['--local'];
  return async sql => {
    let stdout;
    try {
      ({ stdout } = await promisify(execFile)('npx', ['wrangler', 'd1', 'execute', 'DB', ...target, '--json', '--command', sql],
        { cwd: backendDir, maxBuffer: 64 * 1024 * 1024 }));
    } catch (error) {
      stdout = error.stdout;
      if (!stdout) throw new Error(`wrangler d1 execute failed (exit ${error.code})`);
    }
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) throw new Error(`D1 error: ${parsed?.error?.text || 'unknown'}`);
    return parsed.flatMap(r => r.results || []);
  };
}

/**
 * D1 のスナップショットを読み、送信なしで週次処理を実行する。
 * query: (sql) => Promise<rows[]>。SQL に入る値は検証済みの週の日時と週キーだけ。
 */
export async function previewDigest({ query, allowedTeamId, summarize, weekKey, only, now = new Date() }) {
  const week = weekKey ? weekFromKey(weekKey) : targetWeek(now);
  if (!week) throw new Error('--week は月曜日の YYYY-MM-DD で指定してください');
  if (week.to.getTime() > now.getTime()) throw new Error(`対象週 ${week.key} はまだ終わっていません`);
  // ローカルD1は同時に開くとロックされるため、1つずつ読む
  const people = await query('SELECT id, slack_team_id, slack_user_id, display_name, feedback_opt_in FROM people');
  const posts = await query(`SELECT id, author_person_id, target_type, target_id, sentiment, text, created_at FROM posts
    WHERE target_type = 'person' AND created_at >= '${week.from.toISOString()}' AND created_at < '${week.to.toISOString()}'`);
  const deliveryRows = await query(`SELECT person_id, status, attempts, error FROM slack_digest_deliveries WHERE week_key = '${week.key}'`);
  const deliveries = Object.fromEntries(deliveryRows.map(d => [`${week.key}:${d.person_id}`, d]));
  const repo = createMemoryRepo({ people, posts, deliveries });
  // プレビューは読み取り専用。万一呼ばれても書き込まない
  repo.claimDelivery = async () => { throw new Error('preview is read-only'); };
  repo.finishDelivery = async () => { throw new Error('preview is read-only'); };
  const report = await runWeeklyDigest({
    repo, summarize, allowedTeamId, dryRun: true, only, weekKey: week.key, now,
    log: { info() {}, error() {} },
  });
  for (const r of report.results) {
    if (r.status === 'dry_run' && r.summary) {
      const good = r.summary.good || '';
      const motto = r.summary.motto || '';
      const source_sha256 = r.source_sha256;
      const sha256 = await digestApprovalHash({ personId: r.person_id, weekKey: report.week, summary: { good, motto }, sourceSha256: source_sha256 });
      r.approval = { person_id: r.person_id, week: report.week, good, motto, source_sha256, sha256 };
    }
  }
  return { ...report, deliveries: deliveryRows };
}

const VALUE_FLAGS = new Set(['db', 'week', 'only']);
const BOOL_FLAGS = new Set(['gemini', 'show']);

/** CLI引数を fail-closed に検証する。未知の引数・値なし・不正値は例外にする。 */
export function parsePreviewArgs(argv) {
  const parsed = { gemini: false, show: false };
  for (const arg of argv) {
    if (!arg.startsWith('--') || arg === '--') throw new Error(`不正な引数です: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (VALUE_FLAGS.has(key)) {
      if (eq === -1) throw new Error(`--${key} には値が必要です（--${key}=...）`);
      const value = arg.slice(eq + 1);
      if (!value.trim()) throw new Error(`--${key} の値が空です`);
      if (key === 'db') {
        if (!['staging', 'local'].includes(value)) throw new Error('--db=staging か --db=local を指定してください');
        parsed.db = value;
      } else if (key === 'week') {
        if (!weekFromKey(value)) throw new Error('--week は月曜日の YYYY-MM-DD で指定してください');
        parsed.week = value;
      } else if (key === 'only') {
        const ids = value.split(',').map(s => s.trim());
        if (ids.some(id => !id || !PERSON_ID.test(id))) {
          throw new Error('--only は people.id（UUID）をカンマ区切りで指定してください');
        }
        parsed.only = ids;
      }
    } else if (BOOL_FLAGS.has(key)) {
      if (eq !== -1) throw new Error(`--${key} に値は指定できません`);
      parsed[key] = true;
    } else {
      throw new Error(`未知の引数です: --${key}`);
    }
  }
  if (!parsed.db) throw new Error('--db=staging か --db=local を指定してください');
  return parsed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fail = message => { console.error(message); process.exit(1); };
  let args;
  try { args = parsePreviewArgs(process.argv.slice(2)); } catch (error) { fail(error.message); }
  if (!process.env.ALLOWED_SLACK_TEAM_ID) fail('ALLOWED_SLACK_TEAM_ID が .env にありません');
  let summarize = mockSummarize;
  if (args.gemini) {
    if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_MODEL) fail('GEMINI_API_KEY / GEMINI_MODEL が .env にありません');
    ({ summarize } = createGemini({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL }));
  }
  let report;
  try {
    report = await previewDigest({
      query: wranglerRunner(args.db), allowedTeamId: process.env.ALLOWED_SLACK_TEAM_ID, summarize, weekKey: args.week, only: args.only,
    });
  } catch (error) { fail(error.message); }
  console.log(`DB: ${args.db} / 対象週: ${report.week} / 要約: ${args.gemini ? 'Gemini' : 'ダミー'} / 送信: しない（プレビュー）`);
  if (args.show) console.log('※ 本文を表示しています。この出力を Issue・PR・チャット・ログに貼らないでください。');
  for (const r of report.results) {
    const authors = r.authors ? ` Good${r.authors.good}人/Motto${r.authors.motto}人` : '';
    console.log(`- ${r.person_id}: ${r.status}${r.reason ? `:${r.reason}` : ''}${authors}${r.omitted ? ` 非表示:${r.omitted.join(',')}` : ''}`);
    if (args.show && r.preview) {
      console.log(r.preview.replace(/^/gm, '    '));
      if (r.approval) {
        console.log(`    [DIGEST_APPROVED_DIGEST (wrangler secret put で非表示登録し、終了後に secret delete で削除)] ${JSON.stringify(r.approval)}`);
      }
    }
  }
  const pending = report.deliveries.filter(d => d.status !== 'sent');
  console.log(`送信記録（この週）: ${report.deliveries.length}件${pending.length ? ` / 要確認: ${pending.map(d => `${d.person_id}=${d.status}`).join(', ')}` : ''}`);
}
