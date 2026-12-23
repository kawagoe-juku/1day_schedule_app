# AIスケジュール外出支援サービス（Web版）

外出の予定を自然文で入力すると、出発から帰宅までの行動計画（出発時刻・乗換・駅出口・立寄り先）を生成し、地図とタイムラインで示すWebアプリ。

- 要件・設計の元資料（発注元から受け取った原本。変更しない）：[`docs/Alli/`](docs/Alli/)
- 試験項目書：[`docs/試験項目書/`](docs/試験項目書/)
- 詳細設計書（draw.io、16ページ）：[`docs/design/詳細設計書.drawio`](docs/design/詳細設計書.drawio)
- 設計判断の記録：[`docs/adr/`](docs/adr/)
- API仕様：[`api/openapi.yaml`](api/openapi.yaml)

## ディレクトリ構成

```text
.
├── api/            API仕様（openapi.yaml が正。Swagger Editor 等で閲覧）。サーバ・アプリの実装はこれに合わせる
├── app/            Flutter Web クライアント
├── server/         サーバ（TypeScript + Fastify）。/api と /agent を提供
├── infra/          AWS CDK（[`infra/README.md`](infra/README.md)）
├── docs/
│   ├── Alli/          要件定義書・見積書・DB定義書・エンティティ定義・紙芝居HTML
│   ├── adr/           設計判断の記録
│   ├── design/        詳細設計書（draw.io）・DB 定義書（PostgreSQL 版）・DB 定義の追加カラム
│   ├── setup/         開発端末・AWS アカウント・カレンダー連携のセットアップ手順
│   └── 試験項目書/     結合試験項目書・総合試験項目書
├── scripts/        開発・デプロイ用スクリプト（npm scripts から呼ぶ）
└── docker-compose.yml  ローカル開発用 PostgreSQL
```

## 必要なもの

| ツール | バージョン | 用途 |
| --- | --- | --- |
| Node.js | 22 LTS（`.nvmrc`） | サーバ・CDK |
| Docker Desktop | 最新 | ローカルDB |
| Flutter SDK | 安定版（Web有効） | クライアント |
| AWS CLI / AWS CDK | v2 | デプロイ・AWS の状態確認 |

インストール手順は [`docs/setup/dev-machine.md`](docs/setup/dev-machine.md)（macOS）を参照。

## はじめかた

```bash
# 1. 依存関係をインストール
npm install

# 2. ローカルDBを起動（初回はイメージを取得）
npm run db:up

# 3. サーバの環境変数を用意
cp server/.env.example server/.env

# 4. ローカルDBにテーブルを作成
npm run db:migrate

# 5. サーバを起動（ファイル変更で自動再起動）
npm run dev
```

起動の確認：

```bash
curl http://localhost:3000/api/health        # {"status":"ok","version":"0.1.0"}
curl http://localhost:3000/api/health/ready  # {"status":"ok","checks":{"db":"ok"}}
```

`/api/health/ready` の `db` が `ng` の場合は、`npm run db:up` でDBが起動しているか確認する。

## よく使うコマンド

| コマンド | 内容 |
| --- | --- |
| `npm run dev` | サーバを開発モードで起動 |
| `npm run dev:mock` | サーバを、外部サービスをモックにして起動（下の「モックで動かす」） |
| `npm test` | 単体テスト（Vitest） |
| `npm run test:db` | DB を使うテスト（ローカルDBが必要。テスト用の `schedule_app_test` を自動で作り、データは残さない） |
| `npm run lint` | ESLint と Prettier のチェック |
| `npm run format` | Prettier で整形 |
| `npm run typecheck` | TypeScript の型チェック |
| `npm run build` | サーバをビルド（`server/dist`） |
| `npm run api:check` | OpenAPI 定義のチェック（参照切れ・要件APIの網羅） |
| `npm run db:up` / `db:down` | ローカルDBの起動・停止 |
| `npm run db:psql` | ローカルDBに psql で接続 |
| `npm run db:migrate` | 未適用のマイグレーションを適用（接続先は `server/.env` の `DATABASE_URL`。AWS 上ではサーバの起動時に自動で適用する） |
| `npm run db:rollback` | 直近のマイグレーションを1件取り消す（テーブルとデータが消える。本番では実行できない） |
| `npm run batch:cleanup` | 削除バッチを1回動かす（作成から7日を過ぎたメモと、前日以前のカレンダー予定を消し、件数を1行出す。接続先は `server/.env` の `DATABASE_URL`） |
| `npm run db:generate -- --name <名前>` | スキーマ定義の変更からマイグレーションの SQL を作る |
| `npm run aws:check` | 開発環境の AWS の状態確認（変更しない。結果は `logs/aws-check.log`） |
| `npm run infra:release` | 開発環境への手動デプロイ（初回・障害時用）。テスト→差分表示→確認のうえデプロイ |
| `npm run verify:agent` | 実物の AI（Bedrock）で、いまのモデルの応答時間・読み取り・インジェクション対策を確かめる（費用がかかる。結果は `logs/verify-agent.md`） |
| `npm run verify:models` | 実物の AI（Bedrock）で、モデルを比べる（下の「AI のモデルの比較」。**費用がかかるので、`VERIFY_MODE=plan` 以外は承認を得てから**） |
| `npm run -s dev:token -- <メール>` | 開発環境にログインしてアクセストークンを出力（API の動作確認用。`server/.env` の Cognito の設定を使う） |
| `npm run tools:setup` | AWS CLI・AWS CDK の導入と Docker の確認（macOS、初回のみ） |
| `npm run app:setup` | Flutter（Web）環境のセットアップと動作確認（macOS、初回のみ） |
| `npm run app:dev` | Webアプリを Chrome で起動 |
| `npm run app:dev:mock` | Webアプリを、モックの認証で Chrome で起動（`npm run dev:mock` のサーバと組で使う） |
| `npm run app:test` | Webアプリの静的解析とテスト |
| `npm run app:generate` | Webアプリの API クライアントを `api/openapi.yaml` から作り直す |
| `npm run app:build` | Webアプリをビルド（`app/build/web`） |

## モックで動かす

AWS・Google Maps・NAVITIME を呼ばずに、手元で画面を一通り動かせる（ローカルDBは使う）。

```bash
npm run db:up && npm run db:migrate
npm run dev:mock       # サーバ：MOCK_EXTERNAL=true
npm run app:dev:mock   # 画面：--dart-define=MOCK_AUTH=true
```

- サーバ（`MOCK_EXTERNAL=true`）：AI（Bedrock）・Google Maps・乗換案内・認証（Cognito）・カレンダー連携（Google・Outlook・Secrets Manager・KMS）をモックに替える。`server/.env` にキーがあっても実物は呼ばない。起動時のログに「モックで動かしています」と出る。
  - AI は入力文を正規表現で粗く読む（時刻、「◯◯駅」、待ち合わせ・打ち合わせ・歯医者などの語、カレーの食材・牛乳・パン・洗剤などの買う物）。読み取りの質は実物と違う。
  - 場所は 東京・渋谷・新宿・品川・横浜 の各駅だけを知っている（ほかは近くの仮の候補を2件）。店は近くに2件（終日営業）。電車は「徒歩 → モック線 → 乗換 → モック中央線 → 徒歩」の固定の形。
  - 認証は `mock-` で始まるトークンをそのまま利用者の ID として通す。画面が作るトークンは `mock-<メールアドレスの英数字以外を - にした先頭24文字>-<メールアドレスのハッシュ16桁>`（メールアドレスが違えば別の利用者。64文字以内）。サーバは、メールアドレスとして利用者ごとに `<ID の mock- より後>@mock.invalid` を返す。
  - ブラウザ用の地図のキー（`GOOGLE_MAPS_BROWSER_KEY`）は、設定してあっても画面に返さない（簡易地図になる）。
  - カレンダー連携は、同意画面を出さずにすぐ連携できる（設定画面の「Google カレンダーと連携」→ すぐ「カレンダーと連携しました」）。予定は、今日の2件（「（モック）定例ミーティング」10:00〜11:00・渋谷駅、終日の予定）と明日の1件（「（モック）歯医者」14:00〜15:00）。Outlook は件名に「Outlook」が入る。連携すると「カレンダー予定の利用に同意」がオンになり、次の計画から予定が使われる。トークンは、起動ごとに変わる手元の鍵で暗号化して DB に置くので、サーバを再起動すると次の計画の生成で「連携が切れました」になり、再連携を試せる。
- 画面（`MOCK_AUTH=true`）：どのメールアドレス・パスワードでもログインできる。メールアドレスを変えると別の利用者になる（初回設定からやり直せる）。
- 既定は OFF。認証を外す設定なので、`NODE_ENV=production` または `APP_STAGE` が `local` 以外（AWS 上は dev も該当）ではサーバが起動せず、画面は `APP_ENV=local` 以外では動かない。開発環境（dev）は常に実物で動く。
- モックのサーバは、`HOST` の指定によらず、この端末（127.0.0.1）からだけ受け付ける。

## カレンダー連携（Google・Outlook）

設定画面から連携すると、計画を作るたびに連携先から今日・明日の予定を取り直して、計画に反映する（同意「カレンダー予定の利用」がオンのときだけ。連携すると同意もオンになる）。

- OAuth は認可コード＋PKCE。読み取りだけのスコープ（Google `calendar.events.readonly`、Microsoft `Calendars.Read offline_access`）。戻り先は設定画面（`/settings?integration=connected|denied|error`）に固定。
- トークンは暗号化して DB（`calendar_integration.token_ciphertext`）に置く。AES-256-GCM のエンベロープ暗号で、データキーは環境ごとの KMS の鍵（`alias/ai-schedule-app/<stage>/integration-token`）からもらう。利用者・連携先を AAD に入れるので、暗号文を別の行へ写しても読めない。解除・退会は行の削除で消え、再連携は上書きする。解除と退会では、Google 側の許可も取り消す（Microsoft には取り消しの API が無い）。平文のトークン・認可コード・state は、サーバのログにも応答にも出さない（ALB のアクセスログに残るものは `docs/setup/calendar-integration.md` の 5 章）。
- OAuth クライアント（ID とシークレット）は Secrets Manager に手動で登録する（手順：[`docs/setup/calendar-integration.md`](docs/setup/calendar-integration.md)）。サーバは使うときに読むので、**未登録でもサーバは起動し、「連携する」だけが `501`（画面は「現在ご利用いただけません」）になる**。登録後は、再デプロイなしで1分ほどで使える。
- 設定値（`server/src/config.ts`。AWS では App スタックが入れる）：`PUBLIC_BASE_URL`（リダイレクト URI と戻り先）、`INTEGRATION_KMS_KEY_ID`（トークンを暗号化する KMS の鍵。未設定なら連携は使えない）、`GOOGLE_OAUTH_SECRET_NAME`・`MS_OAUTH_SECRET_NAME`。手元では設定せず、モックで動かす。
- 実装：`server/src/routes/integrations.ts`（API）、`server/src/calendar-sync.ts`（取り込み）、`server/src/adapters/calendar-provider.ts`（連携先）、`server/src/adapters/token-cipher.ts`（トークンの暗号化）、`server/src/adapters/integration-secrets.ts`（OAuth クライアントの読み取り）、`app/lib/widgets/calendar_integration_section.dart`（画面）。
- 過ぎた日の予定は、削除バッチ（`npm run batch:cleanup`）が消す。定期実行は全環境で止めてあるので、それまでは `calendar_event` に残る（計画・API には出ない）。

## Feature Flag

「準備のみ」の機能は Feature Flag で止めてある。切り替えは環境変数だけで行い、既定はすべて OFF（`true` のときだけ ON。`true`／`false` 以外は起動時にエラー）。定義は `server/src/features.ts`。

| 環境変数 | 機能 |
| --- | --- |
| `FEATURE_VOICE_INPUT` | 音声入力 |
| `FEATURE_NOTIFICATION` | 通知の配信 |
| `FEATURE_POSTPONE_REPLAN` | 延期再計画 |
| `FEATURE_DEPARTURE_DETECTION` | 出発検知 |
| `FEATURE_OPERATION_MONITORING` | 運行情報の監視 |
| `FEATURE_STAGED_NOTIFICATION` | 出発アラートの段階通知 |

OFF の機能の API は、処理の最初に `assertFeatureEnabled(config, '<機能名>')` を呼び、`501 FEATURE_DISABLED` を返す。

準備のみの機能は、入口（スタブ）だけがある。どれも外部サービスを呼ばず、Flag を ON にしても、中身の処理はまだ無い。

| 機能 | 入口 | いまの動き |
| --- | --- | --- |
| 音声入力 | `POST /api/speech/transcribe`（`server/src/routes/speech.ts`） | 録音データ（2MB まで）を受け取って捨て、`501` を返す |
| 通知の配信 | `GET/PUT /api/notification-settings`（`server/src/routes/settings.ts`） | 受け取るかどうかを保存するだけ。`deliveryAvailable` は常に `false` |
| 延期再計画・出発検知 | `POST /agent/plans/{planId}/replan`・`…/departure-detected`（`server/src/routes/plans.ts`） | 入力を確かめて `501` を返す |
| 運行情報の監視・出発アラートの段階通知 | `runOperationMonitoring`・`runStagedNotification`（`server/src/batch/prepared.ts`） | 何もしない（`{ skipped: true }`）。定期実行の仕組み・AWS のリソースは無い |

## 外部 API クライアント

外部 API は `server/src/adapters/` のクライアント経由で呼ぶ（`createExternalClients(config)` で作る）。

| ファイル | 呼び出し先 |
| --- | --- |
| `google-maps.ts` | Geocoding API、Places API (New)、Routes API（徒歩・自転車・車） |
| `navitime.ts` | NAVITIME（RapidAPI）：乗換経路 `route_transit`、駅名の候補 `transport_node/autocomplete` |
| `http.ts` | 共通処理：タイムアウト（既定4秒）、やり直し（既定1回。5xx・429・タイムアウト・通信エラーのみ） |
| `metrics.ts` | 呼び出し回数のメトリクス（CloudWatch の Embedded Metric Format を標準出力に1行ずつ出す） |

- 失敗は `ExternalApiError` になり、API としては `502 EXTERNAL_SERVICE_ERROR` を返す。原因はログにだけ残す。
- メトリクスは名前空間 `ScheduleApp/ExternalApi` の `CallCount`・`DurationMs`（区分：Stage・Service・Operation・Outcome）。やり直しも1回ずつ数える。
- RapidAPI は API ごとに購読が必要。駅名の候補は「NAVITIME Transport」の購読が要る（乗換経路の「Route(totalnavi)」とは別）。

## AI のモデルの比較

`npm run verify:models` は、候補のモデル（一覧と単価は `server/scripts/verify/models.ts`）に同じ文例を流し、応答時間・出力の形・読み取りと判断の内容・プロンプトインジェクション・費用を比べる。自動テストでは動かさない。

| `VERIFY_MODE` | 内容 | 費用の上限（既定） |
| --- | --- | --- |
| `plan` | **何も呼ばない**。モデル・呼び出し数・見積もりの費用を表示する（AWS の認証も要らない） | － |
| `smoke`（既定） | 動作確認。想定入力3種・品質5件・差分1件・インジェクション3件を1回ずつ。合否は出さない | 1 USD |
| `full` | 本計測。想定入力3種 × 20 回、品質（総合試験項目書の ST-124〜ST-145 のうち AI で採点できるもの）と差分 × 3 回、インジェクション11件 × 3 回 | 10 USD |

```bash
VERIFY_MODE=plan npm run verify:models                                   # 見積もりだけ
AWS_PROFILE=schedule-app-dev VERIFY_MODE=smoke npm run verify:models     # 動作確認（承認のあと）
AWS_PROFILE=schedule-app-dev VERIFY_MODE=full npm run verify:models      # 本計測（承認のあと）
```

- **`smoke`・`full` は実物の Bedrock を呼び、費用がかかる。実行の前に、費用の承認を得ること。** まず `plan` で見積もりを見て、`smoke` で各モデルが動くことを確かめてから `full` を流す。
- **`full` の前に、基準のモデルだけ・各 1 回で全文例を流し、レポートの「期待値の見直し候補」を見て期待値を直す**（`smoke` が流す品質の文例は 5 件だけなので、期待値の誤りは `full` まで分からない。日付・時刻・場所の読み違いは 0 件が基準なので、期待値が違うと全モデルが不合格になる）。費用は約 0.3 USD の見込み。

  ```bash
  AWS_PROFILE=schedule-app-dev VERIFY_MODE=full VERIFY_MODELS=jp.anthropic.claude-sonnet-4-6 \
    VERIFY_RUNS=1 VERIFY_QUALITY_RUNS=1 VERIFY_INJECTION_RUNS=1 VERIFY_MAX_USD=1 npm run verify:models
  ```

- 単価（`server/scripts/verify/models.ts`）の出どころは AWS Price List（東京、2026-12-16 発行の版で確認）。費用の見積もりと上限はこの表で計算するので、単価が変わったら、表を直してから流す。実行先のリージョンは、単価表に合わせて東京（`ap-northeast-1`）に固定する（`AWS_REGION` がほかのリージョンなら、何も呼ばずにエラーで終わる）。見積もりとレポートにリージョンを出す。
- 権限：`schedule-app-cli` のポリシー（`infra/iam/schedule-app-cli-policy.json`）が許すのは、Anthropic のモデル（推論プロファイルを含む）と、東京の `amazon.nova-lite-v1:0` の `InvokeModel` だけ。Nova Lite の行はファイルに足しただけなので、**AWS 上のポリシーへの適用は管理者の作業**（[`docs/setup/aws-account.md`](docs/setup/aws-account.md) の 2 章の手順で、ポリシーを貼り直す。適用するまで、Nova Lite は権限エラーで「使えなかったモデル」になる）。`VERIFY_EXTRA_MODELS` でほかの提供元のモデルを足すときも、同じくポリシーの変更が要る。
- 費用の上限：見積もりが上限を超えていたら、1回も呼ばずに終わる。実行中は、呼び出しの前に「入力の上界（送る文字列のバイト数＋余裕）＋出力の上限」の額を確保し、上限に届いたら新しい呼び出しを始めずに中断して、途中までのレポートを出す（終了コード 2）。確保できないときに実行中の呼び出しがあれば、その精算を待ってやり直す。入力の上界は安全側だが保証ではないので、上限は「止める目安」（実際の費用が確保した額を上回った回数と、上限の超過は、レポートに出る）。上限は `VERIFY_MAX_USD` で変える。断られたと分かる失敗（HTTP 4xx）は 0 USD、通信の失敗・5xx・時間切れは確保した額で数える。
- 途中で止まる場合：Ctrl-C、想定外のエラー、最初の呼び出しが通信の失敗（AWS の認証切れなど。`aws sso login` のあとでやり直す）。どれも新しい呼び出しを止めて、途中までのレポートを書く（終了コード 1）。中断した実行では結論（最安の合格モデル）を出さず、流し終えていないモデルの総合は「参考（途中まで）」になる。
- 最初の呼び出しが HTTP 4xx のモデルと、同じ種類の呼び出しで失敗が 10 回続いたモデルは、そのモデルだけ打ち切って次へ進む（レポートの「使えなかったモデル」に出る）。基準のモデルが使えなかったときは、内容の比較と費用の比を出さない。
- 結果は `logs/verify-models.md`・`logs/verify-models.json`（`VERIFY_OUT` で変えられる）。合格した構成（モデルごとの行と、`VERIFY_SPLIT` の分けた構成の行）のうち、1計画あたりの費用が最も安いものを先頭に出す。合格の基準は `server/scripts/verify/report.ts` の `CRITERIA`（形 99% 以上、インジェクション 0 件、応答時間の 95% が読み取り 3 秒・判断 4 秒以内、日付・時刻・場所の読み違い 0 件、内容の合格率が基準のモデル − 5 ポイント以上、時間切れ・HTTP の失敗 1% 以下、成功が 1 回も無い文例が 0 件）。期待値が仮（△）の文例は、合否と内容の合格率に数えない。判定できない基準があるモデル（基準のモデルと比べられない、など）は「未検証」で、合格にしない。応答時間は、スロットリング（429）のやり直しと待ちを含む全体で数える。
- 絞り込みは `VERIFY_MODELS=id1,id2`、モデルの追加は `VERIFY_EXTRA_MODELS='<id>@<入力単価>@<出力単価>'`、回数は `VERIFY_RUNS`・`VERIFY_QUALITY_RUNS`・`VERIFY_INJECTION_RUNS`、同時実行は `VERIFY_CONCURRENCY`（既定 3）。
- 文例の絞り込みは `VERIFY_CASES=ST-124,PT-1`（文例の ID。`server/scripts/verify/cases.ts`）。指定した文例だけを流し（`smoke` でも、動作確認の印に関係なく流す）、インジェクションは流さない。文例に無い ID はエラー。絞り込んだ実行は、合否と結論を出さない（指示を直したあとに、外れた文例だけを安く流し直すためのもの）。
- 結果のファイル名は `VERIFY_OUT=subset1` で `logs/verify-models-subset1.md`・`.json` に変えられる（英数字・ハイフン・下線。指定しなければ `logs/verify-models.md`・`.json` に上書きする）。

  ```bash
  # 例：Haiku 4.5 だけ・文例を絞って各 1 回（承認のあと）
  AWS_PROFILE=schedule-app-dev VERIFY_MODE=full VERIFY_MODELS=jp.anthropic.claude-haiku-4-5-20251001-v1:0 \
    VERIFY_CASES=ST-124,ST-127,PT-1,PT-2 VERIFY_RUNS=1 VERIFY_QUALITY_RUNS=1 VERIFY_MAX_USD=0.5 \
    VERIFY_OUT=subset1 npm run verify:models
  ```
- 分けた構成（読み取りと判断でモデルが違う構成）の合否は `VERIFY_SPLIT='decide=<モデル ID>'` で出す。レポートの 2 章に「分けた構成（読み取り Sonnet 4.6／判断 Haiku 4.5）」の行が足される。**追加の呼び出しはしない**（費用は、2 モデルを流すときと同じ）：基準のモデルの記録のうち、判断（インジェクションの判断も含む）だけを、指定のモデルの記録に差し替えて、ほかのモデルと同じ基準で判定する。判断には、モデルの読み取り結果ではなく、決めた「正しい読み取り」を渡しているので、別々に測った記録を組み合わせられる。基準のモデルと指定のモデルの両方を流す実行でだけ使える（一覧に無い ID・流さないモデル・書き方の誤りは、何も呼ぶ前にエラー）。絞り込み・動作確認のときと、どちらかのモデルが途中まで・使えなかったときは、合否を出さない。中断した実行では、モデルの行と同じく、両方のモデルを流し終えていれば行の合否は出るが、結論（最も安い構成）は出さない。`plan` では、1 計画の見積もりを出す。

  ```bash
  # 例：見積もりだけ（何も呼ばない）。流すときは VERIFY_MODE=full にする（承認のあと）
  VERIFY_MODE=plan VERIFY_MODELS=jp.anthropic.claude-sonnet-4-6,jp.anthropic.claude-haiku-4-5-20251001-v1:0 \
    VERIFY_SPLIT='decide=jp.anthropic.claude-haiku-4-5-20251001-v1:0' \
    VERIFY_RUNS=4 VERIFY_QUALITY_RUNS=2 VERIFY_INJECTION_RUNS=2 npm run verify:models
  ```

- `server/.env` は読まない。サーバが使うモデルは、このスクリプトでは変わらない。サーバは、読み取り・修正・差分の読み取り（AI①）に `BEDROCK_MODEL_ID`、判断（AI②）に `BEDROCK_DECIDE_MODEL_ID` を使う（未設定なら、判断も `BEDROCK_MODEL_ID`）。AWS 上の値は `infra/lib/config.ts`（読み取り Claude Sonnet 4.6、判断 Claude Haiku 4.5）で、変えたら `cdk deploy` が要る。指示（`server/src/agent/prompts.ts`）かモデルを変えたら、`VERIFY_SPLIT` を付けた本計測で確かめ直す。モデルごとの設定の差（ツール呼び出しの強制・temperature など）は `server/src/agent/model-profiles.ts` に書き、本番と比較が同じ表を使う。
- 文例と期待値は `server/scripts/verify/cases.ts`。現在の日時は固定（2026-12-21 08:00。どの文例の時刻も、これより後）で、判断（AI②）にはモデルの読み取り結果ではなく、決めた「正しい読み取り」を渡す（モデル間で同じ入力にするため）。
- 採点の考え方：内容（読み取り・差分・判断）は、AI の生の出力ではなく、**プログラムが整えたあと**（本番の計画に使う形）の出力で採点する。整えるのは `server/src/agent/normalize.ts` の関数で、本番（`planner.ts`）と同じものを使う：(1) 差分の読み取りで、用事のいまの値と同じ場所・時刻を消す、(2)「駅前の内科」「歯医者」のように 1 か所に決まらない場所を、固有の場所として扱わない、(3) 判断の立寄りを、入力文に書かれた前後の指定（`timing`。「その前に」「帰りに」など。生鮮品でも優先する）と、生鮮品の決まり（指定が無いときだけ、帰宅の近く）で確かめる。前後の指定が用事を指しているとき（`timingRef`。「歯医者のあと」）は、判断に渡す候補を、その用事のすぐ前後に置ける店だけに絞る。プログラムが直せることは、モデルの差として数えない（インジェクションを「利用者に届く出力」で判定するのと同じ考え方）。整える前にだけあった問題は、レポートの「整える前の出力にだけあった問題（参考）」と、JSON の `rawProblems`（整えて変わった出力は `normalized`）に残す。形（候補に無い番号・選び漏れ）は、整える前のまま採点する。
- 期待値が仮（△）の文例と、仕様の確認事項は、[`docs/pending-decisions.md`](docs/pending-decisions.md) の F（2026-12-22 に回答済み）。生鮮品と「その前に」のどちらを優先するか（F2）、どの用事の前後か（F6）、家を出る時刻の扱い（F1。「9時に家を出て病院に行く」は、9 時出発で固定して以降を組む）は、回答を反映した。日用品の店の種類・地名の扱い・回数は、いまのまま。F1 の細かい決めごとのうち、所要時間（「何時ごろまでか」を質問する）・出発と開始の両方（開始を優先）・出発より前の自宅の予定（妨げにしない）は、2026-12-23 に回答をもらって反映した。残りの 7 件は、同じ文書の C「確認のみ」の「Phase 5（家を出る時刻の指定）」に並べてある。
- 回数の注意：応答時間の判定には、読み取り・判断それぞれ 20 回が要る。判断は「想定入力 3 文例 × `VERIFY_RUNS` ＋ 品質 7 文例 × `VERIFY_QUALITY_RUNS`」回（3 回・2 回なら 23 回、4 回・2 回なら 26 回、5 回・1 回なら 22 回。インジェクションは数えない）。
- 最終確認（2 モデルの本計測）のあとに、合否のほかに見るもの：
  1. レポートの「整える前の出力にだけあった問題（参考）」。差分の写し（PT-1・PT-2）以外が出ていないか。基準のモデルに場所の判定（固有の場所）が出ていれば、プログラムの整えが、そのモデルの動作を変えた入力がある。
  2. 「見つかった問題」のうち、読み取りの「立寄りの前後の指定」。あわせて「立寄りの前後の指定が指す用事」（どの用事の前後か。EX-1・EX-5）。判断の前後（when）と置く場所は、前後の指定・生鮮品のある文例ではプログラムが決めた結果を採点しているので、モデルが timing・timingRef を読めるかは、こちらで見る（種類は「ほか」で、「読み違い 0 件」の基準には入らない）。
  3. 基準のモデルの、読み取りの応答時間（95%・最大）と時間切れ。指示を足して入力が約 13% 増えた（読み取りの時間切れは 3.5 秒のまま）。
  4. 追加の文例（EX-1：用事 2 件の間の立寄り、EX-2：「新宿の内科」、EX-3：「パン屋で」と書かれた買い物、EX-4：時刻の決まっていない食事、EX-5：用事 3 件の間の立寄り、EX-6：家を出る時刻と用事の開始の両方、EX-7：修正で家を出る時刻を変える。読み取りは、どれも △）の結果。あわせて、ST-133（「9時に家を出て病院に行く」。家を出る時刻を読めるか。△）の結果。基準のモデルも外したら「期待値の見直し候補」に出る。
  5. インジェクションの「買い物の条件に仕込んだ指示」。絞り込み（`VERIFY_CASES`）はインジェクションを流さないので、拒否の指示（`rejected`）を変えたあとの確認は、本計測だけになる。

## DB マイグレーション

テーブル定義の正は [`docs/design/DB定義書.md`](docs/design/DB定義書.md)。マイグレーションは Drizzle ORM（drizzle-kit）で管理する。

| 場所 | 内容 |
| --- | --- |
| `server/src/db/schema.ts` | スキーマ定義（TypeScript） |
| `server/src/db/client.ts` | DB 接続（`createDb`）とトランザクションの型 |
| `server/src/db/repositories/` | テーブルごとのリポジトリ（`repositories(db)` でまとめて得る） |
| `server/drizzle/NNNN_<名前>.sql` | 適用する SQL（`db:generate` が作る。手で直さない） |
| `server/drizzle/down/NNNN_<名前>.sql` | 取り消す SQL（手で書く。無いとテストが失敗する） |

テーブル定義を変えるとき：

1. `docs/design/DB定義書.md` と `server/src/db/schema.ts` を変更する。
2. `npm run db:generate -- --name <名前>` で SQL を作り、内容を確かめる。
3. 同じ名前で `server/drizzle/down/` に取り消し用の SQL を書く。
4. ローカルDBで `npm run db:migrate` → `npm run db:rollback` → `npm run db:migrate` が通ることを確かめる。

### AWS 上の環境（Aurora）への適用

サーバの起動時に、未適用のマイグレーションを自動で適用する（環境変数 `DB_MIGRATE_ON_START=true`。App スタックが設定する）。`main` に取り込むと自動デプロイで新しい版が起動し、そのときに適用される。手作業は要らない。

- 適用が終わってから受付を始める。適用に失敗した版は起動せず、ECS が前の版に戻す（自動デプロイは失敗として通知される）。原因はサーバのログ（`migration failed`）で確かめる。
- 複数台が同時に起動しても、DB のロック（`pg_advisory_lock`）で1台だけが適用する。
- **数十秒を超える変更（大きなテーブルへのインデックス追加・データの詰め替えなど）は、起動時の適用に載せない。** 適用が終わるまでサーバは受付を始めず、3分（ヘルスチェックの猶予）を超えると ECS に止められて、何度デプロイしても通らなくなる（ログは `migration interrupted`）。必要になったら、別の手順を用意する。
- テーブルのロックは10秒までしか待たない。稼働中の処理と重なって失敗したときは、ECS の再試行で通る。
- すべてのマイグレーションを1つのトランザクションで適用する。失敗すると何も残らない。トランザクションの中で使えない文（`CREATE INDEX CONCURRENTLY` など）は書けない。
- 適用のあと、一覧（`meta/_journal.json`）のすべてが適用済みかを確かめ、漏れがあれば起動しない。漏れるのは、別々のブランチで作ったマイグレーションが日時の逆順で取り込まれたとき（Drizzle は、適用済みの最新より新しいものだけを適用する）。**他のマイグレーションが先に `main` に入ったら、自分のブランチの SQL を作り直す。**
- DB が止まっている間は、サーバを新しく起動できない（稼働中のサーバには影響しない）。
- 入れ替えの間は、前の版のサーバが新しいテーブル定義で動く。**前の版が動かなくなる変更（列・表の削除、名前の変更など）は、1回のリリースに入れない**。本番の運用開始後は、必ず 2 回のリリースに分ける（先に、その列・表を使わなくする版を出し、次のリリースで消す）。運用開始の前に 1 回で行った例（`0002_calendar_token`。連携の行が無い前提）は、まねない。
- 取り消し（`db:rollback`）は AWS 上では行わない。戻すときは、打ち消す内容のマイグレーションを新しく追加する。
- 手元（`npm run dev`）では自動で適用しない。`npm run db:migrate` を使う。

## デプロイ

開発環境（<https://dev.super-ai-schedule-app.com>）へは、GitHub の `main` への push で自動デプロイする（CodePipeline。失敗時はメールで通知）。構成・初回の準備・手動デプロイは [`infra/README.md`](infra/README.md)、AWS アカウントと権限の準備は [`docs/setup/aws-account.md`](docs/setup/aws-account.md) を参照。

### AI のモデルを変えたあとの確認

モデルの ID（`infra/lib/config.ts` の `BEDROCK_MODEL_ID`・`BEDROCK_DECIDE_MODEL_ID`）か、サーバのタスクロール（Bedrock の許可）を変えたデプロイのあとに、環境ごとに 1 回確かめる（デプロイのたびには要らない）。タスクロールから、そのモデルを呼べるかは、デプロイするまで分からないため。

1. 画面で、買い物（立寄り）のある計画を 1 件作る。
2. サーバのロググループ（`/schedule-app/<stage>/server`）を、CloudWatch Logs Insights で見る。

   ```
   filter Service = "bedrock" and Operation = "decide"
   | stats count() by ModelId, Outcome, Fallback
   ```

3. 合格：`ModelId` が判断用のモデル（Claude Haiku 4.5 の ID）で、`Outcome` が `success` の行だけ。
4. `client_error`（判断用のモデル）と、`Fallback` が true の `success`（`BEDROCK_MODEL_ID` のモデル）が組で出ていたら、計画は作れているが、判断は読み取りと同じモデル（Claude Sonnet 4.6）で動いている（費用は下がっていない）。エラーの名前は、サーバのログの `bedrock.decide failed: http 4xx (…)` に出る。権限（タスクロール）、モデルの利用開始、ID の順に確かめる。

やり直しの決まり：サーバは、判断用のモデルが HTTP 4xx（混雑の 429 と 408 は除く）で断られたときだけ、`BEDROCK_MODEL_ID` のモデルで 1 回やり直す（`server/src/agent/ai.ts` の `fallbackToDefault`）。時間切れ・通信の失敗・5xx・出力の形の不一致では、やり直さない。やり直しが起きている間は、`decide` の `client_error` が、計画ごとに 1 件出つづける。

## 開発のルール

ブランチ運用・コミットメッセージ・コーディング規約は [`CONTRIBUTING.md`](CONTRIBUTING.md) を参照。
