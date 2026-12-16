// Cloudflare Cron Trigger から呼ぶ週次ブリーフの入口。
//
// バックエンド（#4）の Worker（backend/src/index.mjs）で次のように組み込む:
//   import { createScheduledWeeklyDigest } from './jobs/scheduled.js';
//   export default {
//     fetch: app.fetch,
//     scheduled: createScheduledWeeklyDigest({ createRepository, createGemini }),
//   };
// wrangler.jsonc: "triggers": { "crons": ["0 0 * * 1"] }   // 毎週月曜 00:00 UTC = 09:00 JST
//
// D1 repo と Gemini は #4 のモジュールを引数で受け取る（このファイルから直接 import しない）。
//
// 環境変数（Worker Secret / vars）:
//   DB                     D1 バインディング（必須）
//   ALLOWED_SLACK_TEAM_ID  送信を許可する学校ワークスペース（必須）
//   GEMINI_API_KEY, GEMINI_MODEL  要約（必須）
//   SLACK_BOT_TOKEN        Bot Token（live では必須。dry-run でも設定されていれば auth.test で疎通確認する）
//   DIGEST_MODE            dry-run（既定）| live-test | live
//   DIGEST_ONLY_PERSON_IDS live-test で送ってよい people.id（1人だけ）。明示同意したテスト受信者だけを書く
//   DIGEST_APPROVED_DIGEST live-test で送信する確認済み要約のJSON（Worker Secret として非表示入力で一時登録し、終了時に削除する。--var や Git には置かない）
//   DIGEST_WEEK            対象週を明示する（'YYYY-MM-DD' の月曜日）。手動の検証・再実行のときだけ一時的に設定し、終わったら消す
//
// 誤設定（不明なモード・空や複数や不正な許可リスト・不正な週・未承認/改変要約）のときは、DB・Gemini・Slack に触れずに終了する。
import { digestApprovalHash, runWeeklyDigest, targetWeek, weekFromKey } from './weeklyDigest.js';
import { authTest, sendDm } from '../slack/client.js';

const MODES = new Set(['dry-run', 'live-test', 'live']);
const PERSON_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

function parseApprovedDigest(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { person_id: personId, week, good, motto, source_sha256: sourceSha256, sha256 } = parsed;
  if (typeof personId !== 'string' || !PERSON_ID.test(personId)) return null;
  if (typeof week !== 'string' || !weekFromKey(week)) return null;
  if (typeof good !== 'string' || typeof motto !== 'string') return null;
  if (typeof sourceSha256 !== 'string' || !SHA256_HEX.test(sourceSha256)) return null;
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
  return {
    personId, weekKey: week, summary: { good, motto },
    sourceSha256: sourceSha256.toLowerCase(), sha256: sha256.toLowerCase(),
  };
}

/** 設定を検証し、足りなければ理由を返す（値そのものはログに出さない）。 */
export function checkDigestConfig(env) {
  const mode = env.DIGEST_MODE || 'dry-run';
  const missing = [];
  if (!MODES.has(mode)) return { mode, error: 'invalid_digest_mode' };
  if (!env.DB) missing.push('DB');
  if (!env.ALLOWED_SLACK_TEAM_ID) missing.push('ALLOWED_SLACK_TEAM_ID');
  if (mode !== 'live-test') {
    if (!env.GEMINI_API_KEY) missing.push('GEMINI_API_KEY');
    if (!env.GEMINI_MODEL) missing.push('GEMINI_MODEL');
  }
  if (mode !== 'dry-run' && !env.SLACK_BOT_TOKEN) missing.push('SLACK_BOT_TOKEN');
  const only = (env.DIGEST_ONLY_PERSON_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (mode === 'live-test') {
    if (only.length === 0) missing.push('DIGEST_ONLY_PERSON_IDS');
    if (!env.DIGEST_APPROVED_DIGEST) missing.push('DIGEST_APPROVED_DIGEST');
  }
  if (missing.length) return { mode, error: 'missing_config', missing };
  if (only.some(id => !PERSON_ID.test(id)) || (mode === 'live-test' && only.length !== 1)) {
    return { mode, error: 'invalid_digest_only_person_ids' };
  }
  const weekKey = env.DIGEST_WEEK?.trim() || undefined;
  if (weekKey && !weekFromKey(weekKey)) return { mode, error: 'invalid_digest_week' };
  let approved;
  if (mode === 'live-test') {
    approved = parseApprovedDigest(env.DIGEST_APPROVED_DIGEST);
    if (!approved) return { mode, error: 'invalid_digest_approved_digest' };
    if (approved.personId !== only[0] || (weekKey && approved.weekKey !== weekKey)) {
      return { mode, error: 'approved_digest_mismatch' };
    }
  }
  return { mode, only: only.length ? only : undefined, ...(weekKey ? { weekKey } : {}), ...(approved ? { approved } : {}) };
}

/** ログ用に、本文や人物情報を含めず件数だけに集計する。 */
export function summarizeReport(report) {
  const counts = {};
  for (const r of report.results) {
    const key = r.reason ? `${r.status}:${r.reason}` : r.status;
    counts[key] = (counts[key] || 0) + 1;
  }
  return { week: report.week, dry_run: report.dry_run, total: report.results.length, counts };
}

export function createScheduledWeeklyDigest({ createRepository, createGemini, fetch: fetchImpl = globalThis.fetch, log = console } = {}) {
  if (typeof createRepository !== 'function' || typeof createGemini !== 'function') {
    throw new TypeError('createRepository and createGemini are required');
  }

  async function run(event, env) {
    const config = checkDigestConfig(env);
    if (config.error) {
      log.error(`[weekly-digest] skipped: ${config.error}${config.missing ? ` (${config.missing.join(', ')})` : ''}`);
      return { skipped: config.error };
    }
    const dryRun = config.mode === 'dry-run';
    const now = new Date(event.scheduledTime);
    if (config.weekKey) {
      if (weekFromKey(config.weekKey).to.getTime() > now.getTime()) {
        log.error('[weekly-digest] skipped: digest_week_not_finished');
        return { skipped: 'digest_week_not_finished' };
      }
      // 消し忘れると毎週同じ週を処理し続ける（送信済みは二重送信しない）ため、毎回ログで知らせる
      log.info?.(`[weekly-digest] week override DIGEST_WEEK=${config.weekKey} (remove after manual run)`);
    }
    if (config.approved) {
      const effectiveWeekKey = config.weekKey || targetWeek(now).key;
      const expectedHash = await digestApprovalHash({
        personId: config.approved.personId,
        weekKey: config.approved.weekKey,
        summary: config.approved.summary,
        sourceSha256: config.approved.sourceSha256,
      });
      if (config.approved.weekKey !== effectiveWeekKey || expectedHash !== config.approved.sha256) {
        log.error('[weekly-digest] skipped: approved_digest_mismatch');
        return { skipped: 'approved_digest_mismatch' };
      }
    }

    // Bot Token の疎通とワークスペース一致を確認する。live では不一致・失敗なら送信しない。
    if (env.SLACK_BOT_TOKEN) {
      try {
        const auth = await authTest(env.SLACK_BOT_TOKEN, fetchImpl);
        const teamMatch = auth.team_id === env.ALLOWED_SLACK_TEAM_ID;
        log.info?.(`[weekly-digest] slack auth.test ok is_bot=${auth.is_bot} team_match=${teamMatch}`);
        if (!dryRun && (!teamMatch || !auth.is_bot)) {
          log.error('[weekly-digest] skipped: bot token is not a bot of the allowed workspace');
          return { skipped: 'slack_team_mismatch' };
        }
      } catch (error) {
        log.error(`[weekly-digest] slack auth.test failed: ${error?.code || 'error'}`);
        if (!dryRun) return { skipped: 'slack_auth_failed' };
      }
    }

    const repo = createRepository(env.DB);
    const summarize = config.approved
      ? undefined
      : createGemini({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL, fetch: fetchImpl }).summarize;
    const report = await runWeeklyDigest({
      repo, summarize, dryRun, only: config.only, weekKey: config.weekKey, approved: config.approved,
      allowedTeamId: env.ALLOWED_SLACK_TEAM_ID,
      now,
      deliver: (slackUserId, payload) => sendDm(slackUserId, payload, env.SLACK_BOT_TOKEN, fetchImpl),
      // 個別ログに本文は含まれない（status/reason/person_idのみ）
      log: { info: () => {}, error: message => log.error(message) },
    });
    const summary = summarizeReport(report);
    log.info?.(`[weekly-digest] mode=${config.mode} ${JSON.stringify(summary)}`);
    return summary;
  }

  return async function scheduled(event, env, ctx) {
    const task = run(event, env).catch(error => {
      // DB停止などで途中終了しても、送信済みは sending/sent が残るので再実行で二重送信しない
      log.error(`[weekly-digest] aborted: ${error?.name || 'Error'}`);
    });
    if (ctx?.waitUntil) ctx.waitUntil(task); else await task;
    return task;
  };
}
