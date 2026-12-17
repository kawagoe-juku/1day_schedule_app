# app（Flutter Web クライアント）

現状は雛形で、全画面の空ページとその間の画面遷移だけがある。各画面の中身は、空ページに書いてある WBS のタスクで実装する。画面は `docs/Alli/紙芝居html/HTML_0831/`（画面の見本 HTML）に合わせる。

## 構成

| 場所 | 内容 |
| --- | --- |
| `lib/main.dart`・`lib/app.dart` | 起動とアプリ全体の設定 |
| `lib/config/app_config.dart` | 接続先の切り替え |
| `lib/api/` | API の呼び出し。`generated/` は自動生成（手で編集しない） |
| `lib/routing/app_router.dart` | 画面のパスと画面遷移（go_router） |
| `lib/theme/app_theme.dart` | 配色・寸法・部品の見た目（画面の見本の `css/common.css` に合わせる） |
| `lib/widgets/` | 複数の画面で使う部品。`AppFrame` は全画面共通の枠（見出し・本文・下部の操作） |
| `lib/screens/` | 画面（1画面1ファイル） |

状態管理は Riverpod（`main.dart` の `ProviderScope`）。

## 画面とパス

| パス | 画面 | 見本 | 実装するタスク |
| --- | --- | --- | --- |
| `/` | ホーム／入力 | 2.2.2 | 6.1 |
| `/login` | ログイン（サインイン・サインアップ・パスワードリセット） | 2.2.1 | 4.3 |
| `/onboarding` | 初回オンボーディング | 2.2.1 | 4.5 |
| `/plans/<計画ID>` | 行動計画（見本の名前は「行動計画結果」） | 2.2.3 | 6.2・6.3 |
| `/routines` | ルーティン設定 | 2.2.4 | 7.3 |
| `/memos` | メモ・買い物リスト | 2.2.5 | 7.4 |
| `/settings` | アカウント・設定 | 2.2.6 | 8.5 |
| `/settings/profile` | プロファイル編集 | 2.2.7 | 8.5 |

未ログインのときはログイン画面へ、ログイン済みで初回設定が済んでいないときは初回設定へ送る（`redirectFor`）。

## 認証

Cognito（メールアドレス＋パスワード）に Amplify Flutter でつなぐ。

| 場所 | 内容 |
| --- | --- |
| `lib/auth/auth_service.dart` | 認証の操作と失敗の種類（画面はこれだけを使う） |
| `lib/auth/amplify_auth_service.dart` | Amplify を使った実体 |
| `lib/auth/session_controller.dart` | ログインの状態。起動時の復元（プロファイルの取得がサーバのエラー・時間切れ・通信不能・サーバから Cognito への接続失敗（502）で失敗したら、`profileRetryDelays` の間隔で自動でやり直す。やり直しの前にも無操作24時間を確かめる。止まっていた DB の再開を待つため。その間、ログイン画面は「準備中です。しばらくお待ちください」と出す）、無操作24時間での打ち切り（`sessionIdleTimeout`。Cognito のリフレッシュトークンは 30 日に延ばしたが、こちらは変えていない）、アクセストークンの受け渡し |
| `lib/auth/validators.dart` | メールアドレス・パスワード・確認コードの入力チェック |

- Cognito の接続先（User Pool ID など）は、起動時に `GET /api/config` で取得する。ビルド時の設定は要らない。
- 手元では、手元のサーバ（`npm run dev`）の `server/.env` に書いた Cognito（開発環境のもの）につながる。
- テストでは `test/auth/fake_auth_service.dart` の代用品を使う。実際の Cognito とのやり取りは、結合試験で確かめる。

## 接続先の切り替え

ビルド・起動時に `--dart-define` で指定する。

| 指定 | 内容 |
| --- | --- |
| `APP_ENV` | 環境名。`local`（既定）・`dev`・`stg`・`prod` |
| `API_BASE_URL` | 接続先の上書き（任意）。画面と API を別のドメインで動かすときだけ使う |

API の接続先は、どの環境でも「画面と同じドメインの `/api`・`/agent`」。開発・検証・本番では CloudFront が、手元では画面の開発サーバ（`web_dev_config.yaml`）が、手元のサーバ（`npm run dev`、ポート 3000）へ転送する。

自動デプロイでは、`scripts/ci-build.sh` がデプロイ先の環境名（`STAGE`）を `APP_ENV` に渡す。手元でのビルドは `APP_ENV=dev npm run app:build` のように指定する。

## コマンド

リポジトリのルートで実行する。

| コマンド | 内容 |
| --- | --- |
| `npm run app:setup` | Flutter（Web）環境のセットアップ（初回のみ） |
| `npm run app:dev` | Chrome で起動 |
| `npm run app:dev:mock` | モックの認証で Chrome で起動（サーバは `npm run dev:mock`） |
| `npm run app:test` | 静的解析とテスト |
| `npm run app:generate` | API クライアント（`lib/api/generated/`）を `api/openapi.yaml` から作り直す |
| `npm run app:build` | ビルド（出力先は `app/build/web`。デプロイ時に S3 へ配置される） |

## API の呼び出し

`api/openapi.yaml` を変えたら `npm run app:generate` を実行し、生成物もコミットする（合っていないと自動デプロイの最初で止まる）。

```dart
final api = ref.watch(apiProvider);
try {
  final profile = await api.profile.getProfile();
} on Object catch (error) {
  final failure = ApiException.from(error); // 種類・利用者向けメッセージ・項目別の入力エラー
}
```

- **認証**：認証が必要な API には、`Authorization: Bearer <JWT>` を自動で付ける（`lib/api/api_client.dart`）。トークンはログインの状態（`SessionController`）から取得し、期限が近ければ自動で更新される。
- **失敗**：通信ライブラリの例外は、`ApiException`（`lib/api/api_exception.dart`）に変換して扱う。
- **null の項目**：API が null を返す項目は、Dart では `String?` のような「省略できる項目」になる。生成前に仕様を整え（`scripts/openapi-for-dart.mjs`）、応答の null は読む前に取り除いている。更新 API に null を送りたい項目は、省略して送る。

## 共通のエラー表示

| 部品 | 使いどころ |
| --- | --- |
| `AsyncValueView`（`lib/widgets/async_value_view.dart`） | 取得したデータを出す領域。取得中は進行中の表示、失敗時は「取得に失敗しました」＋「再試行」をその領域の中に出す |
| `LoadErrorView` | 上の失敗時の表示だけを使いたいとき |
| `FormFieldFrame`（`lib/widgets/form_field_frame.dart`） | 入力項目。ラベル・必須の `*`・入力欄のすぐ下の入力エラー。サーバが返した項目別のエラーは `ApiException.fieldErrors` から渡す |

## 地図（行動計画）

- 線とピンは、計画から `buildPlanMapData`（`lib/plans/plan_map_data.dart`）で作る。線は移動手段ごとに色分け（電車＝青、徒歩＝緑、自転車＝橙、車＝赤）。電車は駅を結ぶ直線で、乗換駅と、降りる駅の出口にピンを置く。
- 表示は `PlanMap`（`lib/widgets/plan_map.dart`）。ブラウザ用の Google Maps のキーがあれば google_maps_flutter（Web は google_maps_flutter_web）、無ければ・読み込めなければ、地図タイルを使わない簡易地図にする（線・ピン・凡例は同じ）。
- キーは `GET /api/config` の `googleMapsBrowserKey` で受け取る（サーバの環境変数 `GOOGLE_MAPS_BROWSER_KEY`。AWS 上では Secrets Manager の `google-maps-api-key_web` から渡す。`infra/README.md`）。キーの認証に失敗したとき（無効・リファラーの不一致・API が未有効）と、10 秒で読み込めないときも簡易地図にする。手元とテストは、キーなし＝簡易地図で動く（Google への通信なし）。
- タイムラインの見出しの右で、地図／均等／一覧を切り替える（既定は均等）。「地図」は地図を画面の高さの約 65% に広げ（広い幅では地図2：右1）、「一覧」は地図を出さない。選んだ表示は、画面を開いている間だけ覚える。

## ブラウザに残すもの

再読み込みしても続けられるよう、次をブラウザ（localStorage。`shared_preferences`）に残す。どれも、ログアウト・ログイン切れで消す。

| キー | 内容 | 場所 |
| --- | --- | --- |
| `session.lastActiveAt` | 最後に操作した時刻（無操作24時間の判定） | `lib/auth/session_controller.dart` |
| `home.pendingPlanId` | 確認質問の途中の計画 ID。ホームを開いたときに計画を取り直し、確認の途中なら続きのカードを出す。完成・失敗・「入力をやり直す」・期限切れ・404 で消す（通信できないときや、サーバの一時的な失敗のときは残す）。未ログインでの起動時とサインインの直後にも消す | `lib/plans/plan_store.dart` |
| `plan.purchaseItems.<計画ID>` | 買う品目（サーバは保存しない）。新しい計画から 20 件まで | `lib/plans/plan_store.dart` |

## フォント

日本語フォント（Noto Sans JP の Regular・SemiBold を、JIS 第1・第2水準＋かな・英数・記号に絞ったもの）を同梱している。最初の表示で文字が「□」にならないようにするため。収録範囲・ライセンス・作り直し方は `assets/fonts/README.md`。

## 手元での確認（モック）

`npm run dev:mock`（サーバ）と `npm run app:dev:mock`（画面）で、AWS・Google Maps・NAVITIME を呼ばずに動かせる。どのメールアドレス・パスワードでもログインできる。詳しくはルートの README の「モックで動かす」。
