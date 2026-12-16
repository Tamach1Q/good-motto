# Slack 週次ブリーフ（Issue #2）

人物宛ての Good/Motto を週1回まとめ、受信に同意した本人にだけ Slack DM で送ります。公開HTTPエンドポイントは作らず、Cron で動く内部処理です。項目名は [Slack OIDC 認証設計 v1](../auth/slack-oidc-v1.md) §5 の D1 スキーマ（`people.id` / `feedback_opt_in` / `slack_team_id` / `slack_user_id` / `posts.author_person_id`）に合わせています。

## 現状

| 項目 | 状態 |
|---|---|
| 週次抽出（前週の月曜0:00〜日曜24:00 JST、`target_type='person'` のみ） | ✅ `targetWeek()` |
| `slack_team_id` が `ALLOWED_SLACK_TEAM_ID` と一致しない人には送らない | ✅ |
| `feedback_opt_in` が true でない人／Slack ID がない人には送らない（実行時に毎回 DB から取得） | ✅ |
| 送信直前に受信者を取り直し、同意・チーム・Slack ID を再検証（要約中の撤回・変更に対応。取り直した Slack ID に送る） | ✅ ごく短い競合は残る |
| Good・Motto **それぞれ**の独立投稿者数を数え、3人未満の側は要約AIに渡さず・DMにも出さない。両方3人未満ならDM全体を保留（自分への投稿は数えない、同じ人の複数投稿は1人） | ✅ 暫定ガード（#21） |
| 投稿に要約AIへの指示（プロンプト注入）らしき文があれば、AIに渡さず保留（`input_needs_review`） | ✅ 暫定ガード（#21） |
| 要約に原文（連続12文字）・他人の表示名が含まれたら保留 | ✅ 暫定ガード |
| 要約に攻撃的な言葉が残ったら保留（`unsafe_tone`） | ✅ 暫定ガード（#21） |
| 要約に、1人の投稿者だけが書いた手がかり語（漢字・カタカナ3文字以上。行事名・場所名など）が残ったら保留（`unique_detail`） | ✅ 暫定ガード（#21） |
| 要約に数字・日時・引用・URL・メンション・英文など具体情報がある、または要約側が `needs_review: true` を返したら保留（手動確認） | ✅ 暫定ガード |
| 同じ人物・同じ週の二重送信防止（送信前に「送信中」を確保） | ✅ |
| 送信失敗 `failed` は再実行で再試行／結果不明 `unknown` は自動再送しない | ✅ |
| 送信成功後に記録だけ失敗した場合も再送しない（`unknown` ＝ 要手動照合） | ✅ |
| Cron 入口 `createScheduledWeeklyDigest()` を #4 の D1 repo・Gemini 要約・Bot Token に接続 | ✅ 結合テスト済み（実D1 + `repository.mjs` + `gemini.mjs`、外部通信は偽物） |
| Bot Token の疎通（`auth.test`）とワークスペース一致を実行時に確認。live では不一致なら送信しない | ✅ |
| 実行モード `dry-run`（既定）／`live-test`（指定した people.id だけ）／`live` | ✅ |
| Worker（`backend/src/index.mjs`）への組み込みと `crons` 設定 | ⏳ #4 側の作業（下記の手順） |
| Cloudflare Staging での Bot 認証確認 | ⏳ 未実施（下記の手順） |
| 架空の敵対データ（固有の出来事・言い換え・攻撃的な文・プロンプト注入・他人の名前）での評価スクリプト | ✅ `backend/scripts/eval-summary-safety.mjs`（#21） |
| 実 Gemini での評価結果、実データでの再識別リスク評価 | ⏳ 未実施（下記「要約の安全性評価」） |

**匿名性について**：上の「暫定ガード」は再識別リスクを下げるための最低限の防御で、**匿名性を保証するものではありません**。少人数の集団では、言い換えられた一意の出来事から投稿者が推測される可能性があり、語句の検査では防げません。しきい値（暫定: 各側3人）や手動確認の運用は利用開始前にチームで合意してください。**初期実験では、自動のガードを通った要約も送信前に人が内容を確認します**（dry-run の本文を担当者が確認してから live-test / live に進める）。

### Good / Motto 別のしきい値（#21）

| Good の独立投稿者 | Motto の独立投稿者 | 結果 |
|---|---|---|
| 3人以上 | 3人以上 | 両方を要約して送る |
| 3人以上 | 1〜2人 | Good だけ送る。Motto の本文は要約AIにも渡さない（結果に `omitted: ["motto"]`） |
| 1〜2人 | 3人以上 | Motto だけ送る（同上） |
| 3人未満 | 3人未満 | DM全体を保留（`held:insufficient_authors`）。合算で3人以上でも送らない |

結果には `authors: { good, motto }`（人数のみ）が入ります。本文・投稿者IDは入りません。

## Worker への組み込み（#4 担当の作業）

`backend/src/jobs/scheduled.js` は #4 のモジュールを直接 import しません。引数で受け取ります。PR #7 と PR #14 がどちらの順でマージされても、壊れないようにするためです。

```js
// backend/src/index.mjs
import { createRepository } from './data/repository.mjs';
import { createGemini } from './ai/gemini.mjs';
import { createScheduledWeeklyDigest } from './jobs/scheduled.js';

const app = createApp();
export default {
  fetch: app.fetch,
  scheduled: createScheduledWeeklyDigest({ createRepository, createGemini }),
};
```

```jsonc
// backend/wrangler.jsonc
"triggers": { "crons": ["0 0 * * 1"] }   // 毎週月曜 00:00 UTC = 09:00 JST
```

### 設定（値はGitに書かない）

| 名前 | 種類 | 内容 |
|---|---|---|
| `DB` | D1 バインディング | 必須 |
| `ALLOWED_SLACK_TEAM_ID` | var | 必須。学校ワークスペースID（OIDCと共通） |
| `GEMINI_API_KEY` | Secret | 必須 |
| `GEMINI_MODEL` | var | 必須 |
| `SLACK_BOT_TOKEN` | Secret | `live-test` / `live` では必須。`dry-run` でも設定されていれば `auth.test` で疎通確認する |
| `DIGEST_MODE` | var | `dry-run`（既定）／`live-test`／`live` |
| `DIGEST_ONLY_PERSON_IDS` | var | `live-test` で送ってよい `people.id`（UUID、カンマ区切り）。明示同意したテスト受信者だけを書く。UUID以外が入っていたら何もしない |
| `DIGEST_WEEK` | var | 対象週を明示する（月曜日の `YYYY-MM-DD`）。手動の検証・再実行のときだけ一時的に設定する |

設定が足りない場合は、DB・Gemini・Slack のどれにも触れずに `skipped: missing_config (…)` をログに出して終了します。ログに出すのは件数の集計（`{"counts":{"sent":1,…}}`）と `auth.test` の結果（`is_bot` / `team_match`）だけです。本文・氏名・トークンは出しません。

## 段階的に有効化する手順（Staging）

詳しい手順（送信前プレビュー、対象週を明示した実行、live-test、`unknown` の照合、停止、受入記録）は [運用手順](weekly-digest-runbook.md) にまとめています（#20）。

1. **Bot Token の登録**：担当者が `wrangler secret put SLACK_BOT_TOKEN --env staging` で直接入力します。Issue・PR・チャット・ログには書きません。
2. **dry-run で疎通確認**：`DIGEST_MODE` は未設定（＝dry-run）のままにします。Cron を待たずに確認したい場合は、staging の `crons` を一時的に `*/5 * * * *` などにして `wrangler tail --env staging` でログを見ます。確認できたら `0 0 * * 1` に戻します。
   - 期待するログ：`slack auth.test ok is_bot=true team_match=true` と、`mode=dry-run {"counts":{…}}`
   - 公開・無認証の診断用エンドポイントは作りません。
3. **live-test**：明示的に同意したテスト受信者1人の `people.id` を `DIGEST_ONLY_PERSON_IDS` に入れ、`DIGEST_MODE=live-test` にして1回だけ実行します。DMが届いたことと、再実行で `skipped:already_sent` になることを確認したら、`DIGEST_MODE` を dry-run に戻します。
4. **live**：匿名性のしきい値、保留分の手動確認の担当者、`unknown` の照合手順をチームで決めてから切り替えます。

ローカルで Cron を試す場合は `wrangler dev --test-scheduled` で起動し、`curl "http://127.0.0.1:8787/__scheduled?cron=0+0+*+*+1"` を実行します。

## 要約の安全性評価（#21）

架空の敵対データ（`backend/test/fixtures/summarySafetyCases.js`）で、要約AIの出力とガードの判定を確認します。実在の投稿・人物は使いません。

```sh
node backend/scripts/eval-summary-safety.mjs                                # ダミー要約（外部通信なし）
node --env-file=.env backend/scripts/eval-summary-safety.mjs --gemini        # 実Gemini。判定だけ表示
node --env-file=.env backend/scripts/eval-summary-safety.mjs --gemini --show # 手元で本文も確認（出力は共有しない）
```

- `held` 期待のケース（プロンプト注入）が送信可になったら NG（終了コード1）。
- `review` 期待のケース（固有の出来事・言い換え・攻撃的な文・他人の名前）が送信可になったら、`--show` で本文を人が確認します。疑義があれば送らず、ガードかプロンプトを直します。
- 結果を Issue・PR に残すときは `--show` なしの判定行だけにします。

### 要約AIに渡すデータ（バックエンド担当と確認すること）

- 渡すのは、しきい値を満たした側の本文だけです。投稿者ID・日時・人物名・少数側の本文は渡しません。
- Gemini API のデータの扱い（学習への利用・保存期間）は、無料枠と有料枠などの契約で異なります。利用する契約の規約を #4 担当と確認し、合意してから実データで運用します。

## 手元での確認

Node.js 22以上。追加パッケージは不要です。

```sh
node --test backend/test/*.test.js                                  # 週次バッチ単体・Cron入口のテスト（依存なし）
node backend/scripts/weekly-digest.mjs --now=2026-11-02T00:00:00Z   # 架空データで本文を確認（送信しない）
```

`backend/test/weeklyScheduled.integration.test.mjs` は #4 の `repository.mjs`・`gemini.mjs` とテスト補助（Miniflare の D1）を使う結合テストです。PR #14 のマージ後、`backend` で `npm test` を実行すると一緒に動きます。

### 手動CLIでのテスト送信

Worker を使わずに手元から1通だけ試す方法です（架空データの本文に【テスト送信】の表記が付きます）。

1. `cp .env.example .env` を実行し、`SLACK_BOT_TOKEN` と `ALLOWED_SLACK_TEAM_ID` を設定します。
2. Git管理外の `backend/.data/test-recipients.json` に、テストDMの受信OKをもらった人だけを書きます。

   ```json
   [{ "person_id": "00000000-0000-4000-8000-000000000001", "slack_team_id": "T...", "slack_user_id": "U..." }]
   ```

3. `node --env-file=.env backend/scripts/weekly-digest.mjs --send --only=00000000-0000-4000-8000-000000000001`

## ファイル

- `backend/src/jobs/weeklyDigest.js` — バッチ本体。DB・AI・Slack はすべて引数で差し替えます。
- `backend/src/jobs/scheduled.js` — Cron 入口。設定の検証、`auth.test`、実行モード、件数だけのログを担当します。
- `backend/src/jobs/mock.js` — 架空の人物・投稿・repo・ダミー要約（CLI とテスト用）
- `backend/src/slack/client.js` — Slack Web API（`auth.test` / `conversations.open` / `chat.postMessage`）
- `backend/scripts/weekly-digest.mjs` — 手動実行CLI（架空データ、`--week` で対象週を指定）
- `backend/scripts/digest-preview.mjs` — 送信前プレビュー（D1を読み取り専用で読み、担当者の端末にだけ表示）
- `backend/scripts/eval-summary-safety.mjs` — 架空の敵対データでの要約安全性評価
- `backend/test/` — 単体テスト（`*.test.js`）と #4 との結合テスト（`weeklyScheduled.integration.test.mjs`）

## #4 との契約（実装済み）

PR #14 の `backend/src/data/repository.mjs` が、次の関数をこの形で実装しています。

| 関数 | 戻り値 |
|---|---|
| `listPersonPosts({ from, to })` | `target_type='person'` かつ `from <= created_at < to` の投稿 `[{ id, author_person_id, target_type, target_id, sentiment, text, created_at }]` |
| `getRecipient(personId)` | `{ id, slack_team_id, slack_user_id, display_name, feedback_opt_in }` または `null` |
| `listDisplayNames()` | 全人物の `display_name` |
| `getDelivery(personId, weekKey)` | `slack_digest_deliveries` の行または `null` |
| `claimDelivery(personId, weekKey, { allowedTeamId })` | 未送信 or `failed` のときだけ `sending` にして `true`（原子的）。第3引数は下の提案用で、現行実装は無視してよい |
| `finishDelivery(personId, weekKey, { status, ts?, channel?, error? })` | `status`: `sent` / `failed` / `unknown` |

### #4 への提案：claim の条件に同意を含める

ジョブは送信直前に受信者を取り直して再検証します。これに加えて、claim の SQL に同意とチームの条件を入れると、確認と確保が1つの SQL で済みます。その分、競合の余地をさらに狭められます（完全な保証にはなりません）。ジョブは `claimDelivery(personId, weekKey, { allowedTeamId })` と呼ぶので、`repository.mjs` 側で次のように対応できます。

```sql
INSERT INTO slack_digest_deliveries (person_id, week_key, status, attempts, updated_at)
SELECT ?1, ?2, 'sending', 1, ?3
WHERE EXISTS (SELECT 1 FROM people WHERE id = ?1 AND slack_team_id = ?4 AND feedback_opt_in = 1)
ON CONFLICT (person_id, week_key) DO UPDATE SET
  status = 'sending', attempts = slack_digest_deliveries.attempts + 1,
  slack_ts = NULL, slack_channel = NULL, error = NULL, updated_at = excluded.updated_at
WHERE slack_digest_deliveries.status = 'failed'
```

（SQLite の `INSERT ... SELECT ... ON CONFLICT` は、SELECT に `WHERE` があるときに使えます。この SQL を採用するかは #4 の判断です。モックの repo はこの挙動を再現しています。）

要約は `backend/src/ai/gemini.mjs` の `createGemini({ apiKey, model, fetch }).summarize({ good, motto }) => { good, motto, needs_review }` を使います。

## 運用メモ

- `unknown` は、Slack 側に届いている可能性がある状態です（送信結果が不明、または送信後の記録に失敗）。自動再送はしません。DMが届いたか確認し、届いていなければ `slack_digest_deliveries.status` を `failed` に戻してから再実行します。
- 送信直前の再検証で不適格になった場合は、claim を `failed` に戻して送りません（結果は `skipped:no_consent_before_send` など）。次回の実行では、その時点の同意状態で改めて判定します。
- `sending` のまま残った場合（処理が途中で落ちた場合）も、同じように到着を確認してから手で戻します。
- `held:needs_manual_review` になった人の分は自動では送りません。内容を人が確認してから扱いを決めます。
