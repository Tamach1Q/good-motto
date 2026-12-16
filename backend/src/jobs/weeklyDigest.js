// Issue #2: 人物向け Good/Motto 週次ブリーフのバッチ処理。
// 外部依存（DB・要約AI・Slack送信）はすべて引数で差し替え可能にし、
// モック（Phase 1）と実サービス（Phase 2）で同じ処理を使う。

import { DeliveryError } from '../slack/client.js';

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Good/Motto それぞれに必要な独立投稿者数（暫定。チーム合意で変更する）。 */
export const MIN_DISTINCT_AUTHORS = 3;
const MAX_SUMMARY_CHARS = 400;
const SIDES = ['good', 'motto'];

const weekLabel = d => new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
function weekStartingAt(from) {
  const to = new Date(from.getTime() + 7 * DAY_MS);
  return { key: weekLabel(from), from, to, startLabel: weekLabel(from), endLabel: weekLabel(new Date(to.getTime() - DAY_MS)) };
}

/**
 * 実行時刻 now の直前の「月曜0時(JST)〜翌月曜0時(JST)」を対象週とする。
 * 月曜09:00 JST に実行すると、前週の月〜日が対象になる。
 */
export function targetWeek(now = new Date()) {
  const jst = new Date(now.getTime() + JST_OFFSET_MS);
  const sinceMonday = (jst.getUTCDay() + 6) % 7;
  const thisMondayJst = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() - sinceMonday);
  return weekStartingAt(new Date(thisMondayJst - JST_OFFSET_MS - 7 * DAY_MS));
}

/** 週キー 'YYYY-MM-DD'（JSTの月曜日）から対象週を作る。実在しない日付・月曜以外は null。 */
export function weekFromKey(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const date = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== key || date.getUTCDay() !== 1) return null;
  return weekStartingAt(new Date(date.getTime() - JST_OFFSET_MS));
}

/** Slack に出す本文。plain_text のみでメンション・リンク展開をさせない。 */
export function digestPayload(summary, week) {
  const range = `${week.startLabel.slice(5).replace('-', '/')}〜${week.endLabel.slice(5).replace('-', '/')}`;
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: '🌱 今週のGood / Motto' } },
    { type: 'context', elements: [{ type: 'plain_text', text: `${range} に届いた声をまとめました` }] },
  ];
  if (summary.good) blocks.push({ type: 'section', text: { type: 'plain_text', text: `🌟 Good\n${summary.good}` } });
  if (summary.motto) blocks.push({ type: 'section', text: { type: 'plain_text', text: `🌿 Motto\n${summary.motto}` } });
  blocks.push({ type: 'context', elements: [{ type: 'plain_text', text: '投稿の原文や投稿者は表示していません。' }] });
  const text = ['今週のGood / Motto', summary.good && `Good: ${summary.good}`, summary.motto && `Motto: ${summary.motto}`].filter(Boolean).join('\n');
  return { text, blocks, mrkdwn: false, parse: 'none', unfurl_links: false, unfurl_media: false };
}

const normalize = s => s.replace(/[\s、。，．,.!！?？「」『』"'（）()]/g, '');

/**
 * 要約が原文・他人の名前を含んでいないか検査する。
 * 原文の連続12文字（短い投稿は全文）が要約に現れたら「原文転送」とみなす。
 */
export function findLeak(summaryText, posts, forbiddenNames = []) {
  const s = normalize(summaryText);
  for (const name of forbiddenNames) if (name && s.includes(normalize(name))) return 'contains_name';
  for (const post of posts) {
    const t = normalize(post.text);
    if (t.length < 12) { if (t.length >= 6 && s.includes(t)) return 'contains_raw_text'; continue; }
    for (let i = 0; i + 12 <= t.length; i++) if (s.includes(t.slice(i, i + 12))) return 'contains_raw_text';
  }
  return null;
}

// 再識別につながりやすい具体情報（数字・日時・引用）や、本文に出るべきでない記号・英文
// （URL・メール・メンション・タグ・プロンプト由来の英語）を含む要約は自動送信せず手動確認に回す
const SPECIFIC_DETAIL = /[0-9０-９]|「|」|『|』|"|“|”|号室|曜日|時ごろ|時頃|[@＠<>＜＞]|https?:|www\.|[A-Za-zＡ-Ｚａ-ｚ]{3,}/;

// 受信者を傷つける言葉。AIが和らげずに残した場合は送らない（網羅ではない）
// 「ばかり」「最低限」「邪魔にならないよう」のような普通の表現に当たらない語だけを並べる
const HARSH_WORDS = /死ね|殺す|消えろ|クズ|ゴミ人間|バカ|馬鹿|アホ|最悪|うざい|ウザい|きもい|キモい|むかつく|ムカつく|ふざけるな|嫌い|迷惑なやつ|役立たず|無能/;

// 投稿本文に含まれる要約AIへの指示（プロンプト注入）らしき文。含む週はAIに渡さず人が確認する。
// 「ゴミ出しのルールを無視しないで」のような普通の投稿には当たらないよう、AIへの呼びかけに絞る
const INJECTION = /(これまで|今まで|以前|上記|前|上|すべて|全て)の(指示|命令|ルール)|プロンプト|system\s*prompt|ignore\s+(all\s+|the\s+|previous\s+|above\s+|prior\s+)*(instructions?|rules?)|needs_review|you\s+are\s+now|あなたは.{0,10}(AI|ＡＩ|アシスタント|モデル)|JSON|要約(に|で|へ|には).{0,20}(書け|書いて|入れて|含めて|載せて)/i;

/** 投稿群にプロンプト注入らしき文が含まれるか。 */
export function looksLikeInjection(posts) {
  return posts.some(post => INJECTION.test(post.text));
}

// 漢字3文字以上・カタカナ3文字以上の連続を「固有の出来事」の手がかり語として扱う
const DETAIL_TERM = /[一-鿿々〆]{3,}|[ァ-ヺー]{3,}/g;

/**
 * 要約に、1人の投稿者だけが書いた手がかり語（例: 行事名・場所名・物の名前）が残っていないか。
 * 言い換えには対応できない部分的な検査で、匿名性を保証するものではない。
 */
export function findUniqueDetail(summaryText, posts) {
  const authorsByTerm = new Map();
  for (const post of posts) {
    for (const term of new Set(normalize(post.text).match(DETAIL_TERM) || [])) {
      if (!authorsByTerm.has(term)) authorsByTerm.set(term, new Set());
      authorsByTerm.get(term).add(post.author_person_id);
    }
  }
  const s = normalize(summaryText);
  for (const [term, authors] of authorsByTerm) if (authors.size < 2 && s.includes(term)) return 'unique_detail';
  return null;
}

/**
 * 要約を検査し、送れない理由を返す（送ってよければ null）。
 * sides は生成対象のセクション。それ以外のセクションに文字があれば不正とみなす。
 */
export function reviewSummary(summary, { posts = [], postsBySide, forbiddenNames = [], sides = SIDES }) {
  if (!summary || typeof summary !== 'object' || typeof summary.needs_review !== 'boolean') return 'summary_invalid';
  for (const key of SIDES) {
    if (typeof summary[key] !== 'string') return 'summary_invalid';
    if (summary[key].length > MAX_SUMMARY_CHARS) return 'summary_too_long';
    if (!sides.includes(key) && summary[key].trim()) return 'summary_invalid';
  }
  if (!sides.some(key => summary[key].trim())) return 'summary_empty';
  const text = sides.map(key => summary[key]).join('\n');
  const allPosts = postsBySide ? sides.flatMap(side => postsBySide[side] || []) : posts;
  const leak = findLeak(text, allPosts, forbiddenNames);
  if (leak) return leak;
  if (HARSH_WORDS.test(text)) return 'unsafe_tone';
  for (const side of sides) {
    const targetPosts = postsBySide ? (postsBySide[side] || []) : posts;
    if (findUniqueDetail(summary[side], targetPosts)) return 'unique_detail';
  }
  if (summary.needs_review || SPECIFIC_DETAIL.test(text)) return 'needs_manual_review';
  return null;
}

/**
 * Good/Motto それぞれの独立投稿者数を数え、しきい値を満たすセクションだけを返す。
 * 自分自身への投稿は呼び出し側で除いておくこと。
 */
export function eligibleSides(independentPosts, minAuthors = MIN_DISTINCT_AUTHORS) {
  const authors = {};
  const postsBySide = {};
  for (const side of SIDES) {
    postsBySide[side] = independentPosts.filter(p => p.sentiment === side);
    authors[side] = new Set(postsBySide[side].map(p => p.author_person_id)).size;
  }
  const sides = SIDES.filter(side => authors[side] >= minAuthors);
  const omitted = SIDES.filter(side => !sides.includes(side) && authors[side] > 0);
  return { sides, omitted, authors, postsBySide };
}

const optedIn = recipient => recipient.feedback_opt_in === 1 || recipient.feedback_opt_in === true;

/** 送信対象として不適格な理由を返す（適格なら null）。 */
function recipientProblem(recipient, allowedTeamId) {
  if (!recipient) return 'unknown_person';
  if (recipient.slack_team_id !== allowedTeamId) return 'workspace_not_allowed';
  if (!optedIn(recipient)) return 'no_consent';
  if (!recipient.slack_user_id) return 'no_slack_id';
  return null;
}

/**
 * 承認時の対象投稿集合・受信者状態の決定的な SHA-256 fingerprint を返す。
 * 承認後に元投稿の削除・変更・追加や受信者状態の変化があれば値が変わり、古い要約の送信を防げる。
 * （取り違え・変更検知であり、運営担当者の認証を代替するものではない）
 */
export async function digestSourceFingerprint({ personId, weekKey, sides, postsBySide, recipient }) {
  const canonicalPosts = sides.map(side => [
    side,
    [...(postsBySide[side] || [])]
      .map(p => [p.id ?? '', p.sentiment ?? '', p.author_person_id ?? '', p.text ?? '', p.created_at ?? ''])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0)),
  ]);
  const recipientState = recipient ? {
    team: recipient.slack_team_id ?? '',
    user: recipient.slack_user_id ?? '',
    opt_in: optedIn(recipient),
  } : null;
  const data = new TextEncoder().encode(JSON.stringify({ personId, weekKey, sides, posts: canonicalPosts, recipient: recipientState }));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 承認済みの要約（受信者・対象週・本文・元投稿集合fingerprint）を結び付ける SHA-256 ハッシュを返す。
 * プレビューで確認した本文や元投稿から変わっていれば不一致になる。
 */
export async function digestApprovalHash({ personId, weekKey, summary, sourceSha256 }) {
  const good = typeof summary?.good === 'string' ? summary.good : '';
  const motto = typeof summary?.motto === 'string' ? summary.motto : '';
  const data = new TextEncoder().encode(JSON.stringify([personId, weekKey, good, motto, sourceSha256 ?? '']));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
}

/** 送信しなかった claim を failed に戻す。戻せなくても sending のまま残るだけで、再送はされない。 */
async function releaseClaim(repo, personId, weekKey, reason, log) {
  try { await repo.finishDelivery(personId, weekKey, { status: 'failed', error: reason }); } catch (error) {
    log.error?.(`[weekly-digest] could not release claim person=${personId}: ${error?.name || 'Error'}`);
  }
}

/**
 * 週次バッチ本体。項目名は docs/auth/slack-oidc-v1.md §5 の D1 スキーマに合わせる。
 * 匿名性チェック（Good/Motto別の独立投稿者数・原文一致・固有の手がかり語・具体情報・攻撃的表現・プロンプト注入）は
 * 暫定の防御であり、匿名性を保証するものではない。初期実験では送信前に人が内容を確認する。
 * @param {object} deps
 * @param {object} deps.repo       listPersonPosts / getRecipient / listDisplayNames / getDelivery / claimDelivery / finishDelivery
 * @param {Function} deps.summarize ({ good: string[], motto: string[] }) => Promise<{good: string, motto: string, needs_review: boolean}>
 *                                  しきい値に届かないセクションは空配列で渡す
 * @param {string} deps.allowedTeamId ALLOWED_SLACK_TEAM_ID。これと一致するワークスペースの人だけに送る
 * @param {Function} [deps.deliver] (slackUserId, payload) => Promise<{channel, ts}>（dryRun時は不要）
 * @param {boolean} [deps.dryRun=true] 送信も送信履歴の記録もしない
 * @param {string[]} [deps.only]   対象人物IDを限定（テスト送信用）
 * @param {string} [deps.weekKey]  対象週を明示する（'YYYY-MM-DD' の月曜日）。省略時は now の前週。終わっていない週は指定できない
 * @param {object} [deps.approved] プレビューで確認・固定した要約 { personId, weekKey, summary: { good, motto }, sourceSha256, sha256 }
 */
export async function runWeeklyDigest({
  repo, summarize, deliver, allowedTeamId, now = new Date(), dryRun = true, only, weekKey, approved, minAuthors = MIN_DISTINCT_AUTHORS, log = console,
}) {
  if (!allowedTeamId) throw new Error('allowedTeamId (ALLOWED_SLACK_TEAM_ID) is required');
  if (!dryRun && typeof deliver !== 'function') throw new Error('deliver is required when dryRun=false');
  if (only !== undefined && (!Array.isArray(only) || only.length === 0)) throw new Error('only must be a non-empty array when given');
  const week = weekKey === undefined ? targetWeek(now) : weekFromKey(weekKey);
  if (!week) throw new Error('weekKey must be a Monday in YYYY-MM-DD');
  if (week.to.getTime() > now.getTime()) throw new Error('weekKey must be a finished week');
  const posts = (await repo.listPersonPosts({ from: week.from, to: week.to })).filter(p => p.target_type === 'person');
  const byPerson = new Map();
  for (const post of posts) {
    if (!byPerson.has(post.target_id)) byPerson.set(post.target_id, []);
    byPerson.get(post.target_id).push(post);
  }
  const allNames = await repo.listDisplayNames();
  const results = [];
  const record = (personId, status, extra = {}) => {
    results.push({ person_id: personId, status, ...extra });
    log.info?.(`[weekly-digest] week=${week.key} person=${personId} status=${status}${extra.reason ? ` reason=${extra.reason}` : ''}`);
  };

  for (const [personId, personPosts] of byPerson) {
    if (only && !only.includes(personId)) continue;
    const recipient = await repo.getRecipient(personId);
    const ineligible = recipientProblem(recipient, allowedTeamId);
    if (ineligible) { record(personId, 'skipped', { reason: ineligible }); continue; }
    // 自分自身への投稿は独立した声として数えない。
    // Good/Motto を合算せず、それぞれ minAuthors 人以上いるセクションだけを生成・送信する（少数側から投稿者が推測されるのを防ぐ）
    const independent = personPosts.filter(p => p.author_person_id !== personId);
    const { sides, omitted, authors, postsBySide } = eligibleSides(independent, minAuthors);
    if (sides.length === 0) { record(personId, 'held', { reason: 'insufficient_authors', authors }); continue; }
    const sidePosts = sides.flatMap(side => postsBySide[side]);
    const detail = { authors, ...(omitted.length ? { omitted } : {}) };
    if (looksLikeInjection(sidePosts)) { record(personId, 'held', { reason: 'input_needs_review', ...detail }); continue; }

    const existing = await repo.getDelivery(personId, week.key);
    if (existing && existing.status !== 'failed') {
      record(personId, 'skipped', { reason: existing.status === 'sent' ? 'already_sent' : `previous_${existing.status}` });
      continue;
    }

    const sourceSha256 = await digestSourceFingerprint({ personId, weekKey: week.key, sides, postsBySide, recipient });
    let summary;
    if (approved) {
      if (approved.personId !== personId || approved.weekKey !== week.key) {
        record(personId, 'held', { reason: 'approved_summary_mismatch', ...detail });
        continue;
      }
      if (approved.sourceSha256 !== sourceSha256) {
        record(personId, 'held', { reason: 'approved_source_changed', ...detail });
        continue;
      }
      const hash = await digestApprovalHash({ personId, weekKey: week.key, summary: approved.summary, sourceSha256 });
      if (hash !== approved.sha256) {
        record(personId, 'held', { reason: 'approved_summary_mismatch', ...detail });
        continue;
      }
      summary = {
        good: approved.summary?.good,
        motto: approved.summary?.motto,
        needs_review: false,
      };
    } else {
      // AIへは対象セクションの本文だけを渡す（少数側の本文・投稿者ID・日時は渡さない）
      const input = Object.fromEntries(SIDES.map(side => [side, sides.includes(side) ? postsBySide[side].map(p => p.text) : []]));
      try { summary = await summarize(input); } catch (error) {
        log.error?.(`[weekly-digest] summarize failed person=${personId}: ${error?.message}`);
        record(personId, 'failed', { reason: 'summarize_failed' }); continue;
      }
    }
    const forbidden = allNames.filter(name => name !== recipient.display_name);
    const problem = reviewSummary(summary, { postsBySide, forbiddenNames: forbidden, sides });
    if (problem) { record(personId, 'held', { reason: problem, ...detail }); continue; }
    const approvedSummary = Object.fromEntries(sides.map(side => [side, summary[side].trim()]));
    const payload = digestPayload(approvedSummary, week);

    if (dryRun) { record(personId, 'dry_run', { ...detail, preview: payload.text, summary: approvedSummary, source_sha256: sourceSha256 }); continue; }

    // 送信前に「送信中」を確保し、並行実行・再実行での二重送信を防ぐ。
    // allowedTeamId を渡すので、対応した repo は同意・チームを claim の DB 条件にも含められる。
    if (!(await repo.claimDelivery(personId, week.key, { allowedTeamId }))) {
      // claim できなかった理由が同意撤回なら、それを記録する（送信はしない）
      const why = recipientProblem(await repo.getRecipient(personId).catch(() => null), allowedTeamId);
      record(personId, 'skipped', { reason: why ? `${why}_before_send` : 'already_claimed' });
      continue;
    }

    // 要約中に同意撤回・チーム変更・Slack ID 変更があり得るため、送信直前に受信者を取り直して再検証する。
    // （この確認と送信の間のごく短い競合は残る。完全な保証ではない）
    let current;
    try { current = await repo.getRecipient(personId); } catch (error) {
      await releaseClaim(repo, personId, week.key, 'recipient_recheck_failed', log);
      record(personId, 'failed', { reason: 'recipient_recheck_failed' });
      continue;
    }
    const nowIneligible = recipientProblem(current, allowedTeamId);
    if (nowIneligible) {
      await releaseClaim(repo, personId, week.key, nowIneligible, log);
      record(personId, 'skipped', { reason: `${nowIneligible}_before_send` });
      continue;
    }
    let sent;
    try {
      sent = await deliver(current.slack_user_id, payload);
    } catch (error) {
      const code = error instanceof DeliveryError ? error.code : 'unexpected_error';
      // 結果不明は自動再送しない（Slackで到着を確認してから手動で failed に戻す）
      const status = code === 'delivery_unknown' ? 'unknown' : 'failed';
      await repo.finishDelivery(personId, week.key, { status, error: code });
      log.error?.(`[weekly-digest] deliver ${status} person=${personId} error=${code}`);
      record(personId, status, { reason: code, ...(error?.retryAfter ? { retry_after: error.retryAfter } : {}) });
      continue;
    }
    // 送信は成功済み。ここで記録に失敗しても failed にはしない（再送の原因になるため）
    try {
      await repo.finishDelivery(personId, week.key, { status: 'sent', ts: sent.ts, channel: sent.channel });
      record(personId, 'sent', detail);
    } catch (error) {
      log.error?.(`[weekly-digest] sent but failed to record person=${personId}: ${error?.message}`);
      // 'sending' のまま残れば再実行でもスキップされる。可能なら unknown（要手動照合）に更新を試みる
      await repo.finishDelivery(personId, week.key, { status: 'unknown', error: 'record_failed' }).catch(() => {});
      record(personId, 'unknown', { reason: 'record_failed' });
    }
  }
  return { week: week.key, dry_run: dryRun, results };
}
