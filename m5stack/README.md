# GOOD / MOTTO Core2 — スタックチャン統合版

Issue #1 / #25 / #30。#18 の HTTPS 取得処理と #33 の表情・吹き出し案を統合。
M5Stack Core2 に設置場所の直近7日間の Good/Motto の傾向を表示する。
API契約は変更しない。既定はオフラインモックであり、実接続はローカル設定で明示的に有効にする。

## 表示

| 条件 | 色・表情 |
| --- | --- |
| 合計5件未満 | グレー・Sleepy |
| Good率65%以上 | 緑・Happy |
| Good率40%以上65%未満 | 黄・Doubt |
| Good率40%未満 | 赤・Sad |

画面下部に取得元・鮮度（MOCK / LIVE / STALE / NO LIVE DATA / MOCK ERROR）と場所IDを常時表示。
STALE は前回成功時の色・表情と「前回の結果だよ」、初回失敗は中立色・NO LIVE DATA を表示する。
通信失敗時に架空データへフォールバックしない。生件数・投稿者・投稿本文を画面やシリアルログに出さない。
描画は M5Stack-Avatar v0.10.0 の Face/DrawContext を同期的に呼び出す方式。別タスクによる再描画競合を避けるため、
自動瞬き・呼吸アニメーションは今回の範囲外。

## ビルド・実機操作

PlatformIO Core を使用する（Arduino C++ / M5Unified / ArduinoJson / M5Stack-Avatar）。
固定バージョンは `platformio.ini` を参照。Arduino IDEを使う場合も同じライブラリをインストールし、
Core2、PSRAM有効を選択する。

```sh
pio run -d m5stack
pio run -d m5stack -t upload
pio device monitor -d m5stack
```

初回はローカルの `phase2_config.h` がない状態で書き込み、モックを確認する。

| ボタン | モック | HTTPS |
| --- | --- | --- |
| A | 前のケース | 操作なし |
| B | 次のケース | 操作なし |
| C | 再読込 | 即時再取得 |

モック5ケース: 8/12 黄 → 13/7 緑 → 7/13 赤 → 2/1 グレー → 0/0 グレー。
起動時はケース1。Bで順に進む。Aで戻る。

## 実API（Phase 2）

1. `m5stack/phase2_config.h.example` を同じ場所の `phase2_config.h` にコピー。
2. Wi-Fi SSID/パスワード、Staging HTTPSオリジン（末尾スラッシュなし）、デバイスキー、場所ID、信頼できるルートCA PEM を設定。
3. `git check-ignore m5stack/phase2_config.h` で管理対象外であることを確認する。秘密値を共有ログに貼らない。
4. 再ビルド・書き込み。起動時および取得完了から5分ごとに `GET /api/v1/places/{id}/counts` を取得。Cで即時更新。
5. NTP同期後にTLS証明書を検証し、Bearerキーを送る。リダイレクトは追跡しない。証明書検証を無効にしない。

Staging: https://good-motto-staging.tamach1q.workers.dev
設定不足・HTTPエラー・不正JSON・Wi-Fi切断時の表示を確認し、復帰後に LIVE に戻ることを検証する。
モックに戻すには、ローカル設定ファイルを安全な場所に退避して再ビルドする（共有リポジトリへは入れない）。

## テスト

```sh
bash m5stack/tests/run_tests.sh
pio run -d m5stack
```

ホストテストは色の境界値と、初回失敗・正常取得・STALE・復帰・モック失敗・ゼロ件と未取得の区別を検証する。
CIにはモックと、秘密値のない設定例を使ったHTTPS分岐のコンパイルを追加。
CIでは実機の接続や描画、実APIの認証は検証できない。

## 実機受入（この統合版では未確認）

- [ ] 5ケースの表情・色・吹き出し・MOCK表示が判定どおり
- [ ] 文字の切れ・ステータス帯との重なり・A/B/C操作を確認
- [ ] Core2で起動・実HTTPS認証・5分更新・C再取得
- [ ] 初回失敗の NO LIVE DATA、取得後の STALE、Wi-Fi復帰後の LIVE
- [ ] 無効な証明書・401・503・不正JSONで新しい値として表示しない
- [ ] 架空の投稿のみで #25 の実サービス統合確認を記録

## ファイル構成

- `m5stack.ino`: 初期化、ポーリング・再接続、ボタン操作
- `counts_provider.h/.cpp`: #18 由来のJSON検証、モック・HTTPS取得
- `mood_logic.h`: 従来の閾値判定
- `presentation_logic.h`: 表示状態・前回成功値の保持
- `avatar_view.h/.cpp`: #33 由来の表情・背景・吹き出しと状態表示
- `platformio.ini`: ビルド構成
- `tests/`: Arduino非依存テスト

複数場所の注目スポット判定は #33 から取り込まない。設置場所ごとの表示に限定する。
