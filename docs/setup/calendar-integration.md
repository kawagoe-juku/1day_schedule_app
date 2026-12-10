# カレンダー連携（Google・Outlook）の準備

カレンダー連携を実際の Google・Microsoft で動かすために、環境ごとに1回だけ行う準備。
OAuth クライアントを Google・Microsoft に登録し、その値（クライアント ID・シークレット）を Secrets Manager に置く。

- **値（クライアント ID・シークレット）は、チャットやチケットに貼らない。** Secrets Manager への登録は、AWS コンソールの画面で行う（コマンドだと履歴に残る）。
- 登録は、アプリのリリースの前でも後でもよい。未登録の間は、設定画面の「連携」が「現在ご利用いただけません」になるだけで、ほかの機能は動く。登録後の再デプロイは不要（1分ほどで有効になる）。
- 手元（`npm run dev:mock`）ではモックで動くので、この準備は要らない。

以下は dev（`https://dev.super-ai-schedule-app.com`）の例。

## 1. Google（Google カレンダー）

1. Google Cloud コンソールで、Maps と同じプロジェクトを開く。
2. 「API とサービス」→「ライブラリ」→ **Google Calendar API** を有効にする。
3. 「OAuth 同意画面」（Google Auth Platform）を作る。
   - 対象（User type）：**外部**
   - アプリ名（例：AIスケジュール外出支援（dev））、サポートのメール、デベロッパーの連絡先
   - 公開ステータス：**テスト**のまま
   - **テストユーザー**：確認に使う Google アカウントを追加する
   - スコープ（データアクセス）：`https://www.googleapis.com/auth/calendar.events.readonly`
     （Wrike 8.1 の記載 `calendar.readonly` より狭い、予定の読み取りだけのスコープにした。2026-12-09 に確認済み）
4. 「認証情報」→「認証情報を作成」→「OAuth クライアント ID」。
   - 種類：**ウェブ アプリケーション**
   - 承認済みのリダイレクト URI：`https://dev.super-ai-schedule-app.com/api/integrations/google/callback`
   - 「承認済みの JavaScript 生成元」は空でよい。
5. 表示された **クライアント ID** と **クライアント シークレット** を、AWS コンソール（東京リージョン）→ Secrets Manager →「新しいシークレットを保存する」→「その他のシークレットのタイプ」で登録する。
   - キー `GOOGLE_CLIENT_ID` ＝ クライアント ID
   - キー `GOOGLE_CLIENT_SECRET` ＝ クライアント シークレット
   - シークレットの名前：**`ai-schedule-app/google-oauth-client`**
   - 暗号化キーは既定（`aws/secretsmanager`）、ローテーションなし。

公開ステータスが「テスト」の間の注意：

- **連携は7日で切れる**（Google の仕様。リフレッシュトークンの期限が7日）。切れると設定画面に「連携が切れました」と出るので、再連携する。
- 連携できるのは、追加したテストユーザーだけ（100人まで）。同意画面に「このアプリは Google で確認されていません」と出ることがある（「続行」で進める）。
- 本番公開の前に、公開ステータスを「本番」にして Google の審査（機密性の高いスコープ）を通す必要がある。プライバシーポリシーの URL、ドメインの所有確認、利用場面の説明が要り、数日〜数週間かかる。

## 2. Microsoft（Outlook カレンダー）

1. Microsoft Entra 管理センター（`https://entra.microsoft.com`）→「アプリの登録」→「新規登録」。
   - 名前（例：AIスケジュール外出支援（dev））
   - サポートされるアカウントの種類：**任意の組織ディレクトリ内のアカウントと、個人の Microsoft アカウント**
   - リダイレクト URI（プラットフォーム：**Web**）：`https://dev.super-ai-schedule-app.com/api/integrations/outlook/callback`
2. 「認証」で、「暗黙的な許可」のチェックが入っていないことを確かめる。
3. 「API のアクセス許可」→「アクセス許可の追加」→ Microsoft Graph →「委任されたアクセス許可」→ **`Calendars.Read`** と **`offline_access`** を追加する（`User.Read` は外してよい）。管理者の同意は不要。
4. 「証明書とシークレット」→「新しいクライアント シークレット」（期限は 12 か月程度）。**「値」**（「シークレット ID」ではない）をその場で控える。
5. 「概要」の **アプリケーション (クライアント) ID** と、4 の **値** を Secrets Manager に登録する。
   - キー `MS_CLIENT_ID` ＝ アプリケーション (クライアント) ID
   - キー `MS_CLIENT_SECRET` ＝ クライアント シークレットの値
   - シークレットの名前：**`ai-schedule-app/microsoft-oauth-client`**

注意：

- クライアント シークレットには期限がある。切れる前に作り直し、Secrets Manager の値を更新して、サーバを再起動（再デプロイ）する（サーバは読めた値を再起動まで覚えているため）。期限日を控えておく。
- 確認には、個人の Microsoft アカウント（outlook.com など）か、登録したテナントのアカウントを使う。ほかの会社のテナントのアカウントは、「発行元の確認」が済むまで同意できないことがある（本番公開の前に検討する）。

## 3. 登録したあと

- 設定画面の「Google カレンダーと連携」「Outlook カレンダーと連携」から連携できる。連携すると、設定の「カレンダー予定の利用に同意」もオンになる。
- トークンは、KMS の鍵（`alias/ai-schedule-app/<stage>/integration-token`。App スタックが作るので、手作業は無い）で暗号化して DB（`calendar_integration.token_ciphertext`）に置く。Secrets Manager には、利用者ごとのシークレットはできない。解除・退会で行ごと消え、再連携では上書きされる。
- 解除・退会のときは、Google 側の許可も取り消す（Google アカウントの「第三者によるアクセス」から消える）。Microsoft には取り消しの API が無いので、アプリ側のトークンを消すだけ（利用者が Microsoft アカウントの「アプリとサービス」から外せる）。取り消しに失敗しても、解除・退会は完了する。
- うまくいかないときは、サーバのログ（CloudWatch Logs）の `calendar integration unavailable`・`calendar integration callback failed` を見る。理由の種類だけが出る（例：`oauth_client_not_found`＝未登録・名前違い、`oauth_client_invalid_shape`＝キー名の違い、`oauth_client_AccessDeniedException`＝権限、`invalid_cookie`・`state_mismatch`＝始めたブラウザと違う（開始時の Cookie が無い・合わない）、`TokenRejectedError`＝認可コード・リダイレクト URI・verifier が合わない（`invalid_grant`）、`…exchangeCode failed: http 400`＝リダイレクト URI やシークレットの違い、`kms.generateDataKey failed: …`・`kms.decrypt failed: …`＝鍵を使えない（権限・鍵の無効化・一時的な失敗）、`token_unreadable`＝保存済みのトークンを復号できない（再連携で直る））。トークンや認可コードは出ない。
- stg・prod を作るときは、同じ形で `ai-schedule-app/<stage>/google-oauth-client`・`ai-schedule-app/<stage>/microsoft-oauth-client` を登録し、リダイレクト URI にその環境の URL を足す。

## 4. 費用（東京）

| 項目 | 月額 |
| --- | --- |
| KMS の鍵（環境ごとに1つ） | $1.00 |
| KMS の呼び出し（計画1回で `Decrypt` 1〜2回、トークンの更新時に `GenerateDataKey` 1回） | 月 2万回まで無料。超えた分は 1万回 $0.03 |
| Secrets Manager：OAuth クライアント2つ（登録した時点から） | $0.80 |

- 利用者ごとのトークンは DB に置くので、連携が何件に増えても費用は変わらない。
- 鍵の自動ローテーションは無効（有効にすると、1年ごとに＋$1、最大 $3/月。切り替えは `infra/README.md`）。

## 5. アクセスログに残るもの

連携先からの戻り（`GET /api/integrations/<google|outlook>/callback?code=…&state=…`）は、URL のクエリごと ALB のアクセスログ（S3 のログ用バケットの `alb/`、90日で削除、非公開）に残る。CloudFront のアクセスログは有効にしていない。サーバのログ（CloudWatch Logs）は、URL のクエリを落として出す。

- `state`：乱数だけ（利用者の ID などは入れない）。だれの・どの連携先の・いつまでの開始かは、署名つきの Cookie（HttpOnly。アクセスログには残らない）に持つ。10分で無効。
- `code`（認可コード）：1回しか使えず、短命（Microsoft の文書では約1分）。トークンに換えるには、PKCE の `code_verifier`（サーバの鍵から導く。URL には出ない）とクライアントシークレットが要るので、ログを読めるだけでは使えない。サーバが受け取った時点で交換済みになる。
- Google の認可エンドポイントは、認可コードを URL のクエリで返す方法しか案内していない（`response_mode` の指定が無い）ため、GET のまま受ける。Microsoft は `response_mode=form_post` に対応するが、別サイトからの POST には `SameSite=Lax` の Cookie が送られず、開始したブラウザとの照合ができなくなるので、同じく GET で受けている。
