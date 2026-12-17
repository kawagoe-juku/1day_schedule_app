import { z } from 'zod';
import { FEATURE_ENV_NAMES } from './features.js';

/** Feature Flag の値。'true' のときだけ ON。'1' や 'on' などは設定ミスとして起動時にエラーにする */
const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');
const featureFlags = Object.fromEntries(FEATURE_ENV_NAMES.map((name) => [name, flag])) as Record<
  (typeof FEATURE_ENV_NAMES)[number],
  typeof flag
>;

const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.url().optional(),
  /**
   * AWS 上では接続情報を Secrets Manager から項目ごとに受け取る（ECS の secrets）。
   * DB_HOST があれば、DATABASE_URL より優先して接続先を組み立てる。
   */
  DB_HOST: z.string().optional(),
  DB_PORT: z.coerce.number().int().min(1).max(65535).default(5432),
  DB_NAME: z.string().optional(),
  DB_USER: z.string().optional(),
  DB_PASSWORD: z.string().optional(),
  /** DB 接続で検証する CA 証明書のファイル（Aurora は TLS 必須。コンテナに RDS の CA を同梱） */
  DB_SSL_CA_PATH: z.string().optional(),
  /**
   * 'true' のとき、サーバの起動時に未適用のマイグレーションを適用してから受付を始める。
   * ECS では App スタックが true にする。手元では false（npm run db:migrate で適用する）。
   */
  DB_MIGRATE_ON_START: flag,
  /** JWT の検証先（ECS では App スタックが設定する。ローカルは .env に dev の値を書く） */
  COGNITO_USER_POOL_ID: z.string().optional(),
  COGNITO_WEB_CLIENT_ID: z.string().optional(),
  /** 環境名（dev・stg・prod）。ECS では App スタックが設定する。メトリクスの区分に使う */
  APP_STAGE: z.string().default('local'),
  /** 外部 API のキー（ECS では Secrets Manager から入る。ローカルは必要なときだけ .env に書く） */
  GOOGLE_MAPS_SERVER_KEY: z.string().min(1).optional(),
  NAVITIME_RAPIDAPI_KEY: z.string().min(1).optional(),
  /**
   * 地図の表示に使う、ブラウザ用の Google Maps のキー（画面に渡す公開前提の値。リファラーの制限で守る）。
   * 未設定なら、画面は地図タイルを使わない簡易地図にする
   */
  GOOGLE_MAPS_BROWSER_KEY: z.string().min(1).optional(),
  /**
   * 計画生成に使う Bedrock のモデル（ECS では App スタックが設定する。未設定なら計画生成は使えない）。
   * 変えるときは npm run verify:agent で確かめること（モデルによって、受け付ける指定が違う）
   */
  BEDROCK_MODEL_ID: z.string().min(1).optional(),
  /**
   * 判断（AI②。立寄りの店と前後の選択・スロットの評価）だけに使う Bedrock のモデル。
   * 未設定なら、判断も BEDROCK_MODEL_ID を使う。読み取り・修正・差分の読み取りは、いつも BEDROCK_MODEL_ID
   */
  BEDROCK_DECIDE_MODEL_ID: z.string().min(1).optional(),
  /** Bedrock を呼ぶリージョン（ECS では実行環境が設定する） */
  AWS_REGION: z.string().default('ap-northeast-1'),
  APP_VERSION: z.string().default('0.1.0'),
  /**
   * 利用者から見たこのアプリの URL（カレンダー連携のリダイレクト URI と、連携後の戻り先に使う）。
   * ECS では App スタックが設定する。手元は画面の開発サーバ（/api は 3000 番へ転送される）
   */
  PUBLIC_BASE_URL: z
    .url()
    .default('http://localhost:8080')
    .transform((url) => url.replace(/\/+$/, '')),
  /**
   * カレンダー連携のトークンを暗号化する KMS の鍵（ARN か ID）。トークンは暗号化して DB に置く。
   * 未設定なら、カレンダー連携は使えない（「連携する」が 501 になる。ほかの機能は動く）
   */
  INTEGRATION_KMS_KEY_ID: z.string().min(1).optional(),
  /** OAuth クライアント（ID とシークレット）を登録した Secrets Manager の名前。値はサーバが使うときに読む */
  GOOGLE_OAUTH_SECRET_NAME: z.string().min(1).optional(),
  MS_OAUTH_SECRET_NAME: z.string().min(1).optional(),
  /**
   * 'true' のとき、外部サービス（AI・Google Maps・乗換案内・認証）を実物の代わりにモックで動かす（手元の画面確認用）。
   * 認証も外れるので、手元以外（NODE_ENV=production、または APP_STAGE が local 以外。AWS 上は dev も該当）では
   * 起動時にエラーにし、受付はこの端末（127.0.0.1）からだけにする
   */
  MOCK_EXTERNAL: flag,
  /** 準備のみの機能の Feature Flag（既定はすべて OFF。一覧は features.ts） */
  ...featureFlags,
});

export type Config = z.infer<typeof ConfigSchema>;

const invalid = (message: string) => new Error(`環境変数が不正です: ${message}`);

/** 環境変数から設定を読み込む。不正な値があれば起動時に例外を投げる。 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
    throw invalid(issues);
  }
  const c = parsed.data;
  if (c.MOCK_EXTERNAL) {
    if (c.NODE_ENV === 'production' || c.APP_STAGE !== 'local') {
      throw invalid(
        'MOCK_EXTERNAL は手元（NODE_ENV が production 以外・APP_STAGE=local）でだけ使えます',
      );
    }
    // 認証を外しているので、この端末の中からだけ受け付ける
    c.HOST = '127.0.0.1';
    // 画面向けの設定（GET /api/config）が返せるよう、仮の値を入れる（モックの認証は見ない）
    c.COGNITO_USER_POOL_ID ||= 'local_mock';
    c.COGNITO_WEB_CLIENT_ID ||= 'mock';
  }
  if (c.NODE_ENV === 'production') {
    // 設定漏れのまま動かさない（DB なし・認証がすべて 401・TLS の検証なしを起動時に見つける）
    const missing = [
      !c.DB_HOST && !c.DATABASE_URL && 'DB_HOST または DATABASE_URL',
      !c.COGNITO_USER_POOL_ID && 'COGNITO_USER_POOL_ID',
      !c.COGNITO_WEB_CLIENT_ID && 'COGNITO_WEB_CLIENT_ID',
      !c.DB_SSL_CA_PATH && 'DB_SSL_CA_PATH',
    ].filter(Boolean);
    if (missing.length > 0) {
      throw invalid(`本番（NODE_ENV=production）では ${missing.join('・')} が必要です`);
    }
  }
  if (c.DB_MIGRATE_ON_START && !c.DB_HOST && !c.DATABASE_URL) {
    throw invalid('DB_MIGRATE_ON_START=true には DB_HOST または DATABASE_URL が必要です');
  }
  if (!c.DB_HOST) return c;
  if (!c.DB_NAME || !c.DB_USER || !c.DB_PASSWORD) {
    throw invalid('DB_HOST を指定する場合は DB_NAME・DB_USER・DB_PASSWORD も必要です');
  }
  const user = encodeURIComponent(c.DB_USER);
  const password = encodeURIComponent(c.DB_PASSWORD);
  return {
    ...c,
    DATABASE_URL: `postgres://${user}:${password}@${c.DB_HOST}:${c.DB_PORT}/${c.DB_NAME}`,
  };
}
