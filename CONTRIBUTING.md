# 開発規約

## ブランチ運用

| ブランチ | 用途 |
| --- | --- |
| `main` | 常にデプロイ可能な状態。直接コミットしない。push されると開発環境へ自動デプロイされる |
| `feature/<概要>` | 機能開発。例：`feature/intent-analysis` |
| `fix/<概要>` | 不具合修正 |

- 作業は `main` からブランチを切り、プルリクエストで `main` に取り込む。
- マージ前に `npm run lint`・`npm run typecheck`・`npm test`・`npm run api:check`・`npm run app:test` がすべて通っていること（自動デプロイの最初にも同じ確認を行い、失敗するとデプロイしない。手元でまとめて確かめるには `bash scripts/ci-build.sh`）。

## コミットメッセージ

1行目は、何をしたかを日本語の1文で書く（`feat:` などの接頭辞は付けない）。補足があれば、1行空けて箇条書きで足す。

```text
メールアドレス変更に、確認コードの再送を追加

- 確認コードの入力に「コードを再送」を足す。送信中と、再送してから 30 秒は押せない
- 再送の失敗は、入力欄の下に理由を出す
```

## コーディング規約（サーバ・CDK：TypeScript）

- 整形は Prettier、静的チェックは ESLint（typescript-eslint）に従う。手で整形ルールを議論しない。
- `strict` を有効にし、`any` は使わない（やむを得ない場合は理由をコメントする）。
- ESM（`"type": "module"`）。相対 import には拡張子 `.js` を付ける。
- 入力値の検証は zod またはルートの JSON スキーマで行い、`api/openapi.yaml` と一致させる。
- エラーは `AppError` を throw し、共通エラー形式（`{ error: { code, message, requestId } }`）で返す。
- ログは `request.log` / `app.log`（pino）を使い、`console.log` は使わない。
- パスワード・トークン・APIキー・位置座標の生データをログに出さない。
- 秘密情報をコードや `.env.example` に書かない。本番は Secrets Manager から取得する。

## 命名

| 対象 | 規則 | 例 |
| --- | --- | --- |
| ファイル | kebab-case | `plan-service.ts` |
| 型・クラス | PascalCase | `PlanItem` |
| 変数・関数 | camelCase | `createPlan` |
| 定数 | UPPER_SNAKE_CASE | `DAILY_PLAN_LIMIT` |
| DB テーブル・カラム | snake_case | `plan_item.start_time` |
| API の JSON | camelCase | `startTime` |

## テスト

- テストは各ワークスペースの `test/`（`server/test/`・`infra/test/`）に置き、ファイル名は `*.test.ts`。
- 外部サービス（Bedrock・Google Maps・乗換案内・カレンダー）は単体テストではモックにする。HTTP で呼ぶものは `server/test/helpers/fake-fetch.ts` の `createFakeFetch()` を、クライアントに `fetch` の代わりに渡す。
- DB を使うテストは `server/test/db/` に置き、`useTestDb()`（`server/test/helpers/test-db.ts`）を使う。`npm run test:db` で動かす（`npm test` と自動デプロイには含めない）。
- 不具合を直すときは、再現するテストを先に追加する。

## API 仕様の変更

1. `api/openapi.yaml` を先に変更し、`npm run api:check` を通す。
2. サーバとアプリの実装を合わせる。
3. 要件定義書と異なる点は、OpenAPI の `info.description` の「要件定義からの差分」に追記する。

## 設計判断の記録（ADR）

技術選定など後から理由を知りたくなる判断は、`docs/adr/NNNN-<概要>.md` に記録する。
