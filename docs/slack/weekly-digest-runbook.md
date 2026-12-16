# Slack 週次DM 運用手順（プレビュー・対象限定送信・再実行・停止）

Issue #20。[週次ブリーフの設計](weekly-digest.md) と [Staging接続手順](../integration/staging.md) を前提にします。

**この手順で守ること**

- 実送信は既定で無効です。Staging の `wrangler.jsonc` は `DIGEST_MODE=dry-run` で、通常の `wrangler deploy --env staging` をすれば dry-run に戻ります。
- 実送信テストは、**明示的に同意した1人**だけを許可リスト（`DIGEST_ONLY_PERSON_IDS`）で指定します。
- 要約本文・投稿・氏名・Slack ID・トークンを、Issue・PR・チャット・Worker のログ・コマンドライン引数（`--var`）・シェル履歴・`wrangler.jsonc` に書きません。本文を見るのは担当者の手元の端末だけです。
- `DIGEST_APPROVED_DIGEST`（承認済み要約）は平文の環境変数（`--var`）に置かず、非表示入力の Worker Secret（`wrangler secret put`）で一時登録し、終了・停止時に必ず `wrangler secret delete` で削除します。
- 投稿は架空の文章だけを使います（実在の出来事・人物を書かない）。
- 匿名性のガードは保証ではありません。初期実験では、送る前に人が本文を確認します（[#21](weekly-digest.md#good--motto-別のしきい値21)）。

## 1. 誤設定のときは送らない

Cron 入口（`backend/src/jobs/scheduled.js`）は、次のときに DB・Gemini・Slack のどれにも触れずに終了します。テストは `backend/test/scheduledWeeklyDigest.test.js`（`#20` の付いたもの）。

| 状況 | ログ（`[weekly-digest] skipped: …`） |
|---|---|
| `DIGEST_MODE` が `dry-run` / `live-test` / `live` 以外（大文字違いを含む） | `invalid_digest_mode` |
| 必須設定がない、`live-test` で許可リストまたは承認済み要約が空、live 系で Bot Token がない | `missing_config (…)` |
| 許可リストに `people.id`（UUID）以外が入っている、または `live-test` で複数人指定されている | `invalid_digest_only_person_ids` |
| `live-test` の `DIGEST_APPROVED_DIGEST` の形式が不正 | `invalid_digest_approved_digest` |
| `live-test` の承認済み要約が受信者・対象週と不一致、または承認後に本文が変わった | `approved_digest_mismatch` |
| `DIGEST_WEEK` が月曜日の `YYYY-MM-DD` でない | `invalid_digest_week` |
| `DIGEST_WEEK` がまだ終わっていない週 | `digest_week_not_finished` |
| live 系で `auth.test` が失敗した | `slack_auth_failed` |
| live 系で Bot Token が別ワークスペース、または Bot でない | `slack_team_mismatch` |

設定が正しくても、次の人には送りません（結果は件数だけログに出ます）。

| 状況 | 結果 |
|---|---|
| 許可リストにない人（live-test） | 処理しない |
| 受信に未同意 | `skipped:no_consent` |
| 許可ワークスペース以外 | `skipped:workspace_not_allowed` |
| 要約中に同意撤回・ワークスペース変更 | `skipped:*_before_send` |
| Good/Motto とも独立投稿者3人未満、ガードで保留 | `held:*` |

## 2. 送信前のプレビュー（担当者の端末だけ）

Staging D1 を**読み取り専用**で読み、送信なしで週次処理を実行して、保留理由と要約を手元に表示します。公開API・Worker のログは使いません。Staging の Cloudflare アカウントに `wrangler login` 済みの担当者だけが実行できます。

```sh
cd backend
# 判定だけ（status / reason / 人数）
node --env-file=../.env scripts/digest-preview.mjs --db=staging --week=2026-11-30 --gemini
# 本文も確認する（出力はどこにも貼らない）
node --env-file=../.env scripts/digest-preview.mjs --db=staging --week=2026-11-30 --gemini --show
```

- `.env` に `ALLOWED_SLACK_TEAM_ID`、`--gemini` を使うなら `GEMINI_API_KEY` / `GEMINI_MODEL` を入れます（値は表示されません）。
- `--week` を省くと前週です。`--only=<people.id>` で1人に絞れます。`--db=local` ならローカル D1 で試せます。
- 末尾の「送信記録（この週）」に `sending` / `unknown` / `failed` が出たら、[6.](#6-unknown--sending-の照合と再実行) で照合します。

## 3. 対象週を明示した手動実行

Cron（毎週月曜 09:00 JST）を待たずに、特定の週で実行します。変数はコマンドラインで渡し、`wrangler.jsonc` には書きません（`people.id` を Git に残さないため）。`--keep-vars` は付けません。次の通常 deploy で変数が `wrangler.jsonc` の値（dry-run）に戻ります。

```sh
cd backend
# dry-run を5分ごとに実行（対象週を固定）
npx wrangler deploy --env staging --var DIGEST_WEEK:2026-11-30 --triggers "*/5 * * * *"
npx wrangler tail --env staging      # 期待: week override DIGEST_WEEK=2026-11-30 と mode=dry-run {"counts":{…}}
# 確認できたら通常の deploy に戻す（DIGEST_WEEK が消え、Cron が月曜に戻る）
npx wrangler deploy --env staging
```

- `DIGEST_WEEK` を消し忘れると毎週同じ週を処理し続けます。毎回 `week override` のログが出るので、`tail` で気づけます。
- 同じ週を何度実行しても、送信済み（`sent`）・結果不明（`unknown`）・送信中（`sending`）の人には再送しません。

## 4. Staging での受入（順番どおりに進める）

前提: #19 の Staging 実接続が済み、#21 のガードが develop に入っていること。テスト受信者から、テストDMを受け取ることへの同意をもらっていること。

1. **auth.test**：Bot Token を `npx wrangler secret put SLACK_BOT_TOKEN --env staging` で登録し、3. の dry-run を実行します。
   期待するログ: `slack auth.test ok is_bot=true team_match=true`
2. **架空文の dry-run**：テスト受信者宛てに、架空の文章を Good・Motto とも別々の3人以上から投稿します。2. のプレビュー（`--show`）で `dry_run` になること、本文に問題がないことを人が確認し、手元の端末に表示された `DIGEST_APPROVED_DIGEST` の JSON を控えます（Issue・PR・チャット・ログ・コマンド履歴には残さない）。
3. **1人だけに live-test**（1回だけ、確認済みの要約を Worker Secret で固定して送信）：

   まず、承認済み要約を非表示入力の Worker Secret として一時登録します（`--var` やコマンド引数には書かない）：

   ```sh
   npx wrangler secret put DIGEST_APPROVED_DIGEST --env staging
   # プロンプトにプレビューで確認した JSON を貼り付ける（端末に表示・履歴に残らない）
   ```

   続いて、1人だけを指定して実行します：

   ```sh
   npx wrangler deploy --env staging --var DIGEST_MODE:live-test --var DIGEST_ONLY_PERSON_IDS:<テスト受信者のpeople.id> \
     --var DIGEST_WEEK:2026-11-30 --triggers "*/5 * * * *"
   npx wrangler tail --env staging      # 期待: mode=live-test {"counts":{"sent":1}}
   ```

   テスト受信者に DM が1通届いたことを確認します。
4. **同じ週の再実行で二重送信しない**：次の5分後の実行で `{"counts":{"skipped:already_sent":1}}` になり、DM が増えていないことを確認します。
5. **dry-run に戻し、承認済み要約 Secret を削除する**（必須 — Secret は通常の deploy だけでは消えません）：

   ```sh
   npx wrangler deploy --env staging
   npx wrangler secret delete DIGEST_APPROVED_DIGEST --env staging
   ```

   `tail` で `mode=dry-run` に戻ったことと、`wrangler secret list --env staging` で `DIGEST_APPROVED_DIGEST` が削除されたことを確認します。
6. 結果を [8.](#8-受入結果の記録) の形式で記録します。

## 5. 停止手順

上から順に、早く効くものです。

| 方法 | コマンド | 効果 |
|---|---|---|
| dry-run に戻し承認Secretを削除 | `npx wrangler deploy --env staging && npx wrangler secret delete DIGEST_APPROVED_DIGEST --env staging` | 以後の実行は送信せず、本文入りSecretも残さない |
| Bot Token を外す | `npx wrangler secret delete SLACK_BOT_TOKEN --env staging` | live 系は `missing_config` で何もしない |
| Cron を止める | Cloudflare ダッシュボードの Worker → Settings → Triggers で Cron を削除 | 週次処理そのものが動かない |

実行中の処理を途中で止めた場合、`sending` が残ることがあります。6. で照合します。

## 6. unknown / sending の照合と再実行

`unknown`（送信結果が不明、または送信後の記録に失敗）と `sending`（処理が途中で終了）は、Slack に届いている可能性があるため自動では再送しません。

```sh
cd backend
# 対象週の送信記録（本文は含まない）
npx wrangler d1 execute DB --env staging --remote --command \
  "SELECT person_id, status, attempts, error, updated_at FROM slack_digest_deliveries WHERE week_key = '2026-11-30' AND status != 'sent'"
```

1. 受信者本人（テストでは担当者）に、その週の DM が届いているか確認します。
2. **届いていた**：記録を `sent` にします（再送しない）。

   ```sh
   npx wrangler d1 execute DB --env staging --remote --command \
     "UPDATE slack_digest_deliveries SET status = 'sent', error = 'reconciled_manually' WHERE week_key = '2026-11-30' AND person_id = '<people.id>' AND status IN ('unknown', 'sending')"
   ```

3. **届いていなかった**：`failed` に戻すと、次の実行で再送の対象になります。

   ```sh
   npx wrangler d1 execute DB --env staging --remote --command \
     "UPDATE slack_digest_deliveries SET status = 'failed', error = 'reconciled_manually' WHERE week_key = '2026-11-30' AND person_id = '<people.id>' AND status IN ('unknown', 'sending')"
   ```

4. 再送するときは 3. の手順で対象週を指定して実行し、終わったら dry-run に戻します。

`failed`（未送信が確実）は、次の実行で自動的に再試行されます。

## 7. 本番（live）に切り替える前に

live は、次がすべて揃うまで使いません。

- Good/Motto 別のしきい値（暫定3人）と保留時の扱いをチームで合意した
- 実 Gemini での安全性評価（`backend/scripts/eval-summary-safety.mjs --gemini`）を実施し、結果を確認した
- Gemini のデータの扱いを #4 担当と確認した
- 保留分・`unknown` の確認担当者を決めた

## 8. 受入結果の記録

Issue・PR には次の形式だけを残します。本文・氏名・Slack ID・`people.id`・トークン・チャンネルIDは書きません。

```text
実施日: 2026-12-XX / 環境: staging / 対象週: 2026-11-30 / 実施: Slack担当
1. auth.test        : OK（is_bot=true team_match=true）
2. 架空文 dry-run   : OK（counts: dry_run=1）／本文の人による確認: OK
3. live-test（1人） : OK（counts: sent=1）／DM到着: 確認済み
4. 同週再実行       : OK（counts: skipped:already_sent=1）／DM増加なし
5. dry-run へ戻す   : OK（mode=dry-run を確認）
unknown / sending   : なし
```
