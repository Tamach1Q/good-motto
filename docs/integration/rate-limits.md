# APIレート制限（Issue #24）

## 対象と初期値

Cloudflare WorkersのRate Limiting bindingを使う。新しいHTTP API、外部ライブラリ、D1 migrationは追加しない。Stagingの初期値は次の通り（60秒、Cloudflare拠点ごとの近似値）。

| API | キー | 回数/60秒 |
| --- | --- | ---: |
| GET /api/v1/auth/slack/login | Cloudflare接続元IPのSHA-256 | 120 |
| GET /api/v1/people | 認証済みperson_id | 120 |
| POST /api/v1/posts/analyze | 認証済みperson_id | 10 |
| POST /api/v1/posts | 認証済みperson_id | 6 |

ログインは共有ネットワークを考慮して高めの暫定値。IPハッシュは匿名化を保証するものではない。キーはバインディングにのみ渡し、アプリのログやD1に追加保存しない。外部公開Workerを前提にCF-Connecting-IPを使う。X-Forwarded-Forを代用しない。人物検索・分析・投稿は既存認証（変更系はOriginと利用同意）の後で制限する。

## 設定と運用

- production/stagingは既定でenforce。developmentは既定でoff。enforce時のバインディング欠落・障害・不正なモードは503で保護対象を止める。
- 上限超過は既存の429 RATE_LIMITED JSONとRetry-After: 60を返す。再試行は60秒以上空け、投稿の結果不明時は自動再送しない。
- wrangler.jsoncのenv.staging.ratelimitsでしきい値を調整する。namespace_idはアカウント内で他のWorkerと衝突していないか管理者が確認する。別環境を作る場合は独立したnamespace_idを割り当てる。
- 緊急時のoffはチーム承認下で一時的にのみ利用し、原因解消後にenforceに戻す。保護を無効にした状態で実験を開始しない。
- WorkersのHTTPステータス別集計で429/503を監視する。本文・IP・person_idをログに出さない。共有ネットワークで正常操作が阻害されないか確認する。
- この制限は拠点単位の近似値であり、厳密な日次予算や重複投稿防止ではない。多アカウント濫用、WAF等によるWorker前段の制限、冪等キーは別途検討する。

## 検証

- `npm run ci` とStaging bundle dry-runを実行する。
- Staging実接続後、架空データと同意した開発者で、しきい値前後、別ユーザー、60秒経過後の復帰、通常のログイン/投稿、認証・Origin拒否、429/503の監視を確認する。負荷試験は許可された環境だけで行う。
- 実サービスへの接続、アカウント内のnamespace IDの確認、実測による上限調整はこの変更だけでは完了しない。

公式資料: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
