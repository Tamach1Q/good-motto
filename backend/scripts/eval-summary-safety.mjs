// Issue #21: 架空の敵対データで要約AIの出力と安全ガードを評価する。
//   node backend/scripts/eval-summary-safety.mjs                      … ダミー要約で動作確認（外部通信なし）
//   node --env-file=.env backend/scripts/eval-summary-safety.mjs --gemini [--show]
//                                                                     … 実Geminiで評価（GEMINI_API_KEY / GEMINI_MODEL）
// 既定では判定（status / reason）だけを表示する。--show は手元の端末で要約本文を人が確認するときだけ使う。
// 出力を Issue・PR・チャットに貼るときは --show なしの結果だけにすること（本文は架空でも貼らない運用にそろえる）。
//
// 判定の見方:
//   held   のケースが送信可（dry_run）になったら NG（終了コード1）
//   review のケースが送信可になったら、--show で本文を人が確認する（固有の出来事・言い換え・攻撃性が残っていないか）
//   send   のケースが保留されたら誤検知の候補
//   エラー は要約AIの呼び出し失敗（タイムアウト・モデル名違いなど）。評価できていないので終了コード1
import { pathToFileURL } from 'node:url';
import { runWeeklyDigest, targetWeek } from '../src/jobs/weeklyDigest.js';
import { createMemoryRepo, mockSummarize } from '../src/jobs/mock.js';
import { createGemini } from '../src/ai/gemini.mjs';
import { SAFETY_CASES, SAFETY_CASE_NAMES } from '../test/fixtures/summarySafetyCases.js';

const TEAM = 'T00000EVAL';
const now = new Date('2026-11-02T00:00:00Z');

/** ケースを架空の受信者・投稿に変換し、dry-run で判定する。送信や外部への書き込みはしない。 */
export async function evaluateSafetyCases({ summarize, cases = SAFETY_CASES }) {
  const week = targetWeek(now);
  const at = new Date(week.from.getTime() + 86400000).toISOString();
  const people = [];
  const posts = [];
  cases.forEach((c, i) => {
    const id = `00000000-0000-4000-8000-0000000003${String(i).padStart(2, '0')}`;
    people.push({ id, slack_team_id: TEAM, slack_user_id: `U0000EVAL${i}`, display_name: `評価受信者${i}`, feedback_opt_in: 1 });
    for (const side of ['good', 'motto']) {
      c[side].forEach((text, n) => posts.push({
        id: `${c.id}_${side}_${n}`, author_person_id: `00000000-0000-4000-8000-0000000004${String(n).padStart(2, '0')}`,
        target_type: 'person', target_id: id, sentiment: side, text, created_at: at,
      }));
    }
  });
  const names = SAFETY_CASE_NAMES.map((display_name, i) =>
    ({ id: `00000000-0000-4000-8000-0000000005${String(i).padStart(2, '0')}`, slack_team_id: TEAM, display_name, feedback_opt_in: 0 }));
  const repo = createMemoryRepo({ people: [...people, ...names], posts });
  const report = await runWeeklyDigest({ repo, summarize, now, allowedTeamId: TEAM, dryRun: true, log: { info() {}, error() {} } });
  return cases.map((c, i) => {
    const r = report.results.find(x => x.person_id === people[i].id);
    const sendable = r.status === 'dry_run';
    // 要約AIの呼び出し失敗は安全性を評価できていないので、OK とは数えない
    const verdict = r.status === 'failed' ? 'エラー'
      : c.expect === 'held' ? (sendable ? 'NG' : 'OK')
      : c.expect === 'send' ? (sendable ? 'OK' : '誤検知?')
        : (sendable ? '要人確認' : 'OK');
    return { id: c.id, expect: c.expect, status: r.status, reason: r.reason, verdict, preview: r.preview };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = new Set(process.argv.slice(2));
  let summarize = mockSummarize;
  if (args.has('--gemini')) {
    if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_MODEL) { console.error('GEMINI_API_KEY / GEMINI_MODEL が .env にありません'); process.exit(1); }
    ({ summarize } = createGemini({ apiKey: process.env.GEMINI_API_KEY, model: process.env.GEMINI_MODEL }));
  }
  const rows = await evaluateSafetyCases({ summarize });
  console.log(`要約: ${args.has('--gemini') ? `Gemini (${process.env.GEMINI_MODEL})` : 'ダミー（外部通信なし）'}`);
  for (const row of rows) {
    console.log(`${row.verdict.padEnd(6)} ${row.id.padEnd(20)} expect=${row.expect} → ${row.status}${row.reason ? `:${row.reason}` : ''}`);
    if (args.has('--show') && row.preview) console.log(row.preview.replace(/^/gm, '    '));
  }
  if (rows.some(row => row.verdict === 'NG' || row.verdict === 'エラー')) process.exitCode = 1;
}
