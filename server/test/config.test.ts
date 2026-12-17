import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('未指定の項目は既定値になる', () => {
    const c = loadConfig({});
    expect(c.PORT).toBe(3000);
    expect(c.NODE_ENV).toBe('development');
    expect(c.DATABASE_URL).toBeUndefined();
  });

  it('カレンダー連携の設定は任意。PUBLIC_BASE_URL は既定が手元の画面で、末尾の / を落とす', () => {
    const c = loadConfig({});
    expect(c.PUBLIC_BASE_URL).toBe('http://localhost:8080');
    expect(c.INTEGRATION_KMS_KEY_ID).toBeUndefined();
    expect(c.GOOGLE_OAUTH_SECRET_NAME).toBeUndefined();
    expect(c.MS_OAUTH_SECRET_NAME).toBeUndefined();
    expect(loadConfig({ PUBLIC_BASE_URL: 'https://dev.example.com/' }).PUBLIC_BASE_URL).toBe(
      'https://dev.example.com',
    );
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'dev.example.com' })).toThrow('PUBLIC_BASE_URL');
  });

  it('PORTは数値に変換される', () => {
    expect(loadConfig({ PORT: '8080' }).PORT).toBe(8080);
  });

  it('DB_HOST などの項目から DATABASE_URL を組み立てる（パスワードは URL エンコード）', () => {
    const c = loadConfig({
      DB_HOST: 'db.example.internal',
      DB_NAME: 'schedule_app',
      DB_USER: 'app_admin',
      DB_PASSWORD: 'p@ss/word',
    });
    expect(c.DATABASE_URL).toBe(
      'postgres://app_admin:p%40ss%2Fword@db.example.internal:5432/schedule_app',
    );
  });

  it('DB_HOST だけで他の項目がないとエラーになる', () => {
    expect(() => loadConfig({ DB_HOST: 'db.example.internal' })).toThrow('DB_NAME');
  });

  it('本番では DB の接続設定・JWT の検証先・TLS の CA が必須', () => {
    const prod = { NODE_ENV: 'production' };
    expect(() => loadConfig(prod)).toThrow('DB_HOST または DATABASE_URL');
    const db = { DATABASE_URL: 'postgres://u:p@db.example.internal:5432/app' };
    expect(() => loadConfig({ ...prod, ...db })).toThrow('COGNITO_USER_POOL_ID');
    const cognito = { COGNITO_USER_POOL_ID: 'ap-northeast-1_x', COGNITO_WEB_CLIENT_ID: 'c' };
    expect(() => loadConfig({ ...prod, ...db, ...cognito })).toThrow('DB_SSL_CA_PATH');
    const ca = { DB_SSL_CA_PATH: '/app/certs/ca.pem' };
    expect(loadConfig({ ...prod, ...db, ...cognito, ...ca }).NODE_ENV).toBe('production');
  });

  it('DB_MIGRATE_ON_START は既定で false。true にするには DB の接続設定が要る', () => {
    expect(loadConfig({}).DB_MIGRATE_ON_START).toBe(false);
    expect(() => loadConfig({ DB_MIGRATE_ON_START: 'true' })).toThrow('DB_MIGRATE_ON_START');
    const db = { DATABASE_URL: 'postgres://u:p@db.example.internal:5432/app' };
    expect(loadConfig({ DB_MIGRATE_ON_START: 'true', ...db }).DB_MIGRATE_ON_START).toBe(true);
    // 'true'・'false' 以外は設定ミスとして扱う
    expect(() => loadConfig({ DB_MIGRATE_ON_START: '1', ...db })).toThrow('環境変数が不正です');
  });

  it('判断（AI②）のモデル（BEDROCK_DECIDE_MODEL_ID）は省略できる。空文字は受け付けない', () => {
    expect(loadConfig({}).BEDROCK_DECIDE_MODEL_ID).toBeUndefined();
    expect(
      loadConfig({ BEDROCK_MODEL_ID: 'model-a', BEDROCK_DECIDE_MODEL_ID: 'model-b' }),
    ).toMatchObject({ BEDROCK_MODEL_ID: 'model-a', BEDROCK_DECIDE_MODEL_ID: 'model-b' });
    // 判断のモデルだけを設定しても、起動はできる（BEDROCK_MODEL_ID が無ければ、計画生成は使えないまま）
    expect(loadConfig({ BEDROCK_DECIDE_MODEL_ID: 'model-b' }).BEDROCK_MODEL_ID).toBeUndefined();
    expect(() => loadConfig({ BEDROCK_DECIDE_MODEL_ID: '' })).toThrow('環境変数が不正です');
  });

  it('不正な値は起動時にエラーになる', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow('環境変数が不正です');
  });

  it('MOCK_EXTERNAL は既定で OFF。本番では使えない（認証が外れるため、起動時にエラーにする）', () => {
    expect(loadConfig({}).MOCK_EXTERNAL).toBe(false);
    const prod = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:p@db.example.internal:5432/app',
      COGNITO_USER_POOL_ID: 'ap-northeast-1_x',
      COGNITO_WEB_CLIENT_ID: 'c',
      DB_SSL_CA_PATH: '/app/certs/ca.pem',
    };
    expect(loadConfig(prod).MOCK_EXTERNAL).toBe(false);
    expect(() => loadConfig({ ...prod, MOCK_EXTERNAL: 'true' })).toThrow('MOCK_EXTERNAL');
    // 環境名が local 以外でも使えない（NODE_ENV の設定漏れがあっても、AWS 上では起動しない）
    expect(() => loadConfig({ MOCK_EXTERNAL: 'true', APP_STAGE: 'dev' })).toThrow('MOCK_EXTERNAL');
    // 認証を外しているので、この端末の中からだけ受け付ける
    expect(loadConfig({ MOCK_EXTERNAL: 'true', HOST: '0.0.0.0' }).HOST).toBe('127.0.0.1');
    expect(loadConfig({ HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
    // 'true' 以外の書き方（1・on など）は、設定ミスとして起動時にエラー
    expect(() => loadConfig({ MOCK_EXTERNAL: '1' })).toThrow('MOCK_EXTERNAL');
  });

  it('MOCK_EXTERNAL のとき、Cognito の設定が空なら仮の値を入れる（設定済みの値は変えない）', () => {
    expect(loadConfig({ MOCK_EXTERNAL: 'true', COGNITO_USER_POOL_ID: '' })).toMatchObject({
      MOCK_EXTERNAL: true,
      COGNITO_USER_POOL_ID: 'local_mock',
      COGNITO_WEB_CLIENT_ID: 'mock',
    });
    const set = { COGNITO_USER_POOL_ID: 'ap-northeast-1_x', COGNITO_WEB_CLIENT_ID: 'c' };
    expect(loadConfig({ MOCK_EXTERNAL: 'true', ...set })).toMatchObject(set);
    expect(loadConfig({}).COGNITO_USER_POOL_ID).toBeUndefined();
  });
});
