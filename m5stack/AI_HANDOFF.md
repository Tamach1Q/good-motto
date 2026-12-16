# GOOD / MOTTO Core2 — 開発引き継ぎ

更新: 2026-12-16。セットアップと受入項目は [README.md](README.md) を参照。

- #18 の HTTPS provider、TLS検証、認証、JSON範囲検証を保持する。
- #33 のスタックチャン表示案を、同じ取得・判定経路に統合する。
- API契約: [contract-v1.md](../docs/api/contract-v1.md)。色の閾値は65%/40%、5件未満はグレー。
- `counts_provider.cpp` は実通信・モックを分離する。実通信に失敗してもモックへ切り替えない。
- `presentation_logic.h` は成功済みの状態と鮮度を分離する。
- `avatar_view.cpp` は同期描画のみ。状態帯を他タスクが上書きしないこと。
- 実機確認・実HTTPS疎通・表示の品質は #25 で検証する。複数場所判定は別途仕様合意する。
- Gitに設定ファイル・トークン・実投稿を入れない。main/developへ直接pushしない。
- PRのbaseはdevelop。第三者レビューとCI成功を確認してからマージ。
