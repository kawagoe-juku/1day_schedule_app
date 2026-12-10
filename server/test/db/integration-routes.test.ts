/**
 * カレンダー連携の API を、実際の DB で確かめる（連携先とシークレットは代用品。実物は呼ばない）。
 * 取り込みは実際にコミットするので、useTestDb（テストごとの巻き戻し）は使わず、
 * このファイル専用の利用者 ID を使って、終わったら消す。
 */
import { createHash } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq, like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  TokenRejectedError,
  type CalendarProviderClient,
  type ProviderEvent,
  type ProviderTokens,
} from '../../src/adapters/calendar-provider.js';
import { CognitoTokenRejectedError } from '../../src/adapters/cognito.js';
import { ExternalApiError } from '../../src/adapters/http.js';
import { localTokenCipher, tokenAad } from '../../src/adapters/token-cipher.js';
import { buildApp, loggerOptions } from '../../src/app.js';
import { createCalendarDeps } from '../../src/calendar-sync.js';
import { loadConfig } from '../../src/config.js';
import { createDb, type DbConnection } from '../../src/db/client.js';
import type { CalendarProvider } from '../../src/db/repositories/calendar-integration-repository.js';
import { repositories } from '../../src/db/repositories/index.js';
import { calendarEvent, calendarIntegration, user } from '../../src/db/schema.js';
import { fakeAi, fakeMaps, fakeNavitime, HOME, INPUT, NOW } from '../helpers/agent-fakes.js';
import { schemaErrors } from '../helpers/openapi.js';
import { fakeCognito, fakeVerifier } from '../helpers/route-app.js';
import { testDatabaseUrl } from '../helpers/test-db.js';

const BASE = 'https://app.example.com';
const config = loadConfig({ NODE_ENV: 'test', PUBLIC_BASE_URL: BASE });
const U1 = 'integ-test-user-1';
const U2 = 'integ-test-user-2';
const auth = (userId = U1) => ({ authorization: `Bearer token-${userId}` });
const SIGNING_KEY = 'SIGNING-KEY-VALUE';
const TOKENS: ProviderTokens = {
  accessToken: 'ACCESS-TOKEN-VALUE',
  refreshToken: 'REFRESH-TOKEN-VALUE',
  expiresInSeconds: 3600,
};
const SECRET_VALUES = /SIGNING-KEY-VALUE|ACCESS-TOKEN-VALUE|REFRESH-TOKEN-VALUE|AUTH-CODE-VALUE/;

let conn: DbConnection;
let app: FastifyInstance | undefined;
const clean = () => conn.db.delete(user).where(like(user.id, 'integ-test-%'));
beforeAll(async () => {
  conn = createDb(testDatabaseUrl(), { maxConnections: 5 });
  await clean();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  await clean();
});
afterAll(async () => {
  await conn.close();
});

/** 連携先の代用。同意画面の URL に state と code_challenge を載せ、呼ばれた内容を記録する */
function fakeProvider() {
  const state = {
    tokens: TOKENS as ProviderTokens,
    exchangeError: undefined as Error | undefined,
    revokeError: undefined as Error | undefined,
    events: [] as ProviderEvent[],
    listError: undefined as Error | undefined,
    /** 交換の途中で起きることをまねる（その間の退会など） */
    onExchange: undefined as (() => Promise<unknown>) | undefined,
  };
  const exchanges: { code: string; codeVerifier: string; redirectUri: string }[] = [];
  const revoked: string[] = [];
  const client: CalendarProviderClient = {
    scope: 'test.scope',
    signingKey: SIGNING_KEY,
    authorizationUrl: ({ state: s, codeChallenge, redirectUri }) =>
      `https://provider.example.com/auth?${new URLSearchParams({ state: s, code_challenge: codeChallenge, redirect_uri: redirectUri })}`,
    async exchangeCode(params) {
      exchanges.push(params);
      if (state.exchangeError) throw state.exchangeError;
      await state.onExchange?.();
      return state.tokens;
    },
    refresh: async () => state.tokens,
    async listEvents() {
      if (state.listError) throw state.listError;
      return state.events;
    },
    async revoke(token) {
      revoked.push(token);
      if (state.revokeError) throw state.revokeError;
    },
  };
  return { client, state, exchanges, revoked };
}

async function setup(options: { baseUrl?: string; configured?: boolean } = {}) {
  const repos = repositories(conn.db);
  await repos.users.ensure(U1);
  await repos.users.update(U1, { homeLatitude: HOME.lat, homeLongitude: HOME.lng });
  const cipher = localTokenCipher();
  const cipherState: {
    encryptError?: Error;
    decryptError?: Error;
    decryptHang?: boolean;
    /** 復号がこの時間だけ遅れて、そのあと成功する */
    decryptDelayMs?: number;
  } = {};
  const provider = fakeProvider();
  let time = NOW.getTime();
  const logs: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logs.push(chunk.toString());
      done();
    },
  });
  const { ai } = fakeAi({});
  const cognito = fakeCognito();
  app = await buildApp({
    config: { ...config, PUBLIC_BASE_URL: options.baseUrl ?? BASE },
    verifier: fakeVerifier,
    cognito: cognito.client,
    records: { db: conn.db, now: () => new Date(time) },
    plans: {
      db: conn.db,
      ai,
      googleMaps: fakeMaps().maps,
      navitime: fakeNavitime,
      now: () => new Date(time),
    },
    integrations: {
      db: conn.db,
      cipher: {
        async encrypt(...args) {
          if (cipherState.encryptError) throw cipherState.encryptError;
          return cipher.encrypt(...args);
        },
        async decrypt(...args) {
          if (cipherState.decryptError) throw cipherState.decryptError;
          if (cipherState.decryptHang) return new Promise(() => {});
          if (cipherState.decryptDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, cipherState.decryptDelayMs));
          }
          return cipher.decrypt(...args);
        },
      },
      // 実物と同じく、取り消しの API があるのは Google だけ
      provider: async (p) =>
        (options.configured ?? true)
          ? p === 'google'
            ? provider.client
            : { ...provider.client, revoke: undefined }
          : undefined,
      now: () => new Date(time),
    },
    logger: { ...loggerOptions('info'), stream },
  });
  const server = app;
  const call = (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    headers: Record<string, string> = auth(),
  ) => server.inject({ method, url, headers });
  /** 連携を始めて、同意画面の URL に載った state と、Cookie の値を取り出す */
  const start = async (p: CalendarProvider = 'google', userId = U1) => {
    const response = await call('POST', `/api/integrations/${p}`, auth(userId));
    const url = new URL(response.json().authorizationUrl as string);
    const setCookie = response.headers['set-cookie'] as string;
    return {
      response,
      state: url.searchParams.get('state')!,
      codeChallenge: url.searchParams.get('code_challenge')!,
      setCookie,
      cookie: setCookie.split(';')[0]!,
    };
  };
  /** 連携先から戻ってきたブラウザの要求（認証ヘッダーは無い） */
  const callback = (
    query: Record<string, string>,
    cookie: string | undefined,
    p: CalendarProvider = 'google',
  ) =>
    server.inject({
      method: 'GET',
      url: `/api/integrations/${p}/callback?${new URLSearchParams(query)}`,
      headers: cookie ? { cookie } : {},
    });
  const connect = async (p: CalendarProvider = 'google') => {
    const started = await start(p);
    return callback({ code: 'AUTH-CODE-VALUE', state: started.state }, started.cookie, p);
  };
  const list = async (userId = U1) =>
    (await call('GET', '/api/integrations', auth(userId))).json().items as {
      provider: string;
      status: string;
      connectedAt: string | null;
      lastSyncedAt: string | null;
    }[];
  return {
    repos,
    cipher,
    cipherState,
    /** 保存済みのトークン（復号したもの） */
    async tokens(p: CalendarProvider = 'google', userId = U1) {
      const row = await repos.calendarIntegrations.findByProvider(userId, p);
      return row && cipher.decrypt(row.tokenCiphertext, tokenAad(userId, p));
    },
    /** 連携の行の数（全利用者） */
    linked: async () =>
      (await conn.db.select().from(calendarIntegration)).filter((r) =>
        r.userId.startsWith(U1.slice(0, -1)),
      ).length,
    provider,
    cognito,
    call,
    start,
    callback,
    connect,
    list,
    logs: () => logs.join(''),
    advance: (ms: number) => (time += ms),
  };
}
const locationOf = (response: { headers: Record<string, unknown> }) =>
  response.headers.location as string;

describe('GET /api/integrations', () => {
  it('google・outlook の2件を必ず返す。未連携は not_connected', async () => {
    const t = await setup();
    const response = await t.call('GET', '/api/integrations');
    expect(response.json()).toEqual({
      items: [
        { provider: 'google', status: 'not_connected', connectedAt: null, lastSyncedAt: null },
        { provider: 'outlook', status: 'not_connected', connectedAt: null, lastSyncedAt: null },
      ],
    });
    expect(schemaErrors('IntegrationList', response.json())).toEqual([]);
  });

  it('連携済み・エラーの状態を返す。シークレットの名前・エラーの内容・ほかの利用者の連携は出さない', async () => {
    const t = await setup();
    await t.connect('google');
    await t.connect('outlook');
    await t.repos.calendarIntegrations.update(U1, 'outlook', {
      status: 'error',
      lastError: 'token_rejected',
    });
    const response = await t.call('GET', '/api/integrations');
    expect(response.json().items).toEqual([
      {
        provider: 'google',
        status: 'connected',
        connectedAt: expect.stringMatching(/\+09:00$/),
        lastSyncedAt: null,
      },
      expect.objectContaining({ provider: 'outlook', status: 'error' }),
    ]);
    expect(schemaErrors('IntegrationList', response.json())).toEqual([]);
    expect(response.body).not.toMatch(/token_rejected|secret|cipher|generation|v1\./i);
    expect((await t.list(U2)).map((i) => i.status)).toEqual(['not_connected', 'not_connected']);
  });

  it('認証なしは 401', async () => {
    const t = await setup();
    for (const [method, url] of [
      ['GET', '/api/integrations'],
      ['POST', '/api/integrations/google'],
      ['DELETE', '/api/integrations/google'],
      ['GET', '/api/calendar/events'],
    ] as const) {
      expect((await t.call(method, url, {})).statusCode).toBe(401);
    }
  });
});

describe('POST /api/integrations/{provider}（連携の開始）', () => {
  it('同意画面の URL（state・code_challenge・固定のリダイレクト URI）と、Cookie を返す', async () => {
    const t = await setup();
    const { response, state, codeChallenge, setCookie } = await t.start();
    expect(response.statusCode).toBe(200);
    expect(schemaErrors('IntegrationStart', response.json())).toEqual([]);
    const url = new URL(response.json().authorizationUrl as string);
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE}/api/integrations/google/callback`);
    expect(codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // state は乱数だけ（URL はアクセスログに残るので、利用者の ID を入れない）
    expect(state).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(response.json().authorizationUrl).not.toContain(U1);
    // Cookie は「中身.署名」。中身は利用者・プロバイダー・乱数（＝state）・期限（10分後）
    const [body, signature] = setCookie.split(';')[0]!.split('=')[1]!.split('.');
    expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const payload = JSON.parse(Buffer.from(body!, 'base64url').toString()) as {
      u: string;
      p: string;
      n: string;
      e: number;
    };
    expect(payload).toEqual({ u: U1, p: 'google', n: state, e: NOW.getTime() / 1000 + 600 });
    expect(setCookie).toBe(
      `__Host-oauth_n_google=${body}.${signature}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600; Secure`,
    );
    // __Host- の条件（Domain を付けない）。応答はキャッシュさせない
    expect(setCookie).not.toContain('Domain');
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('毎回、別の乱数になる。http の手元では Secure を付けない', async () => {
    const t = await setup({ baseUrl: 'http://localhost:8080' });
    const first = await t.start();
    const second = await t.start();
    expect(first.cookie).not.toBe(second.cookie);
    expect(first.state).not.toBe(second.state);
    expect(first.setCookie).not.toContain('Secure');
    // __Host- は https でしか使えないので、手元では付けない
    expect(first.setCookie).toMatch(
      /^oauth_n_google=[A-Za-z0-9_.-]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600$/,
    );
    const outlook = await t.start('outlook');
    expect(outlook.cookie).toMatch(/^oauth_n_outlook=/);
    // 手元の名前でも、最後まで通る
    const done = await t.callback({ code: 'AUTH-CODE-VALUE', state: second.state }, second.cookie);
    expect(locationOf(done)).toBe('http://localhost:8080/settings?integration=connected');
    expect(done.headers['set-cookie']).toBe(
      'oauth_n_google=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
    );
  });

  it('知らないプロバイダーは 400', async () => {
    const t = await setup();
    const response = await t.call('POST', '/api/integrations/yahoo');
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('連携先が未設定なら 501。Cookie も出さない', async () => {
    const t = await setup({ configured: false });
    const response = await t.call('POST', '/api/integrations/google');
    expect(response.statusCode).toBe(501);
    expect(response.json().error.code).toBe('FEATURE_DISABLED');
    expect(response.headers['set-cookie']).toBeUndefined();
  });
});

describe('GET /api/integrations/{provider}/callback', () => {
  it('成功：トークンをシークレットに置き、連携の行を作り、設定画面へ 302。Cookie を消す', async () => {
    const t = await setup();
    const { state, cookie, codeChallenge } = await t.start();
    // 認証ヘッダーなしで通る
    const response = await t.callback({ code: 'AUTH-CODE-VALUE', state }, cookie);
    expect(response.statusCode).toBe(302);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=connected`);
    // 消すときも、置いたときと同じ名前・属性
    expect(response.headers['set-cookie']).toBe(
      '__Host-oauth_n_google=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Secure',
    );
    expect(response.headers['cache-control']).toBe('no-store');

    // 交換には、開始時の code_challenge に合う verifier と、同じリダイレクト URI を使う
    expect(t.provider.exchanges).toHaveLength(1);
    const exchange = t.provider.exchanges[0]!;
    expect(exchange.code).toBe('AUTH-CODE-VALUE');
    expect(exchange.redirectUri).toBe(`${BASE}/api/integrations/google/callback`);
    expect(createHash('sha256').update(exchange.codeVerifier).digest('base64url')).toBe(
      codeChallenge,
    );

    const row = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    expect(row).toMatchObject({ status: 'connected', scope: 'test.scope' });
    // DB に置くのは暗号文だけ（平文のトークンは、どの列にも無い）。復号すると元のトークン
    expect(row.tokenCiphertext).toMatch(/^v1(\.[A-Za-z0-9_-]+){4}$/);
    expect(JSON.stringify(row)).not.toMatch(SECRET_VALUES);
    expect(await t.tokens()).toEqual({
      refreshToken: 'REFRESH-TOKEN-VALUE',
      accessToken: 'ACCESS-TOKEN-VALUE',
      expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
    });
    // 別の利用者・別の連携先のものとしては読めない
    expect(await t.cipher.decrypt(row.tokenCiphertext, tokenAad(U2, 'google'))).toBeUndefined();
    expect(await t.cipher.decrypt(row.tokenCiphertext, tokenAad(U1, 'outlook'))).toBeUndefined();
  });

  it('連携と同時に「カレンダー予定の利用」の同意がオンになる。拒否・失敗では変わらない', async () => {
    const t = await setup();
    const consent = async (userId = U1) =>
      (await t.repos.users.findById(userId))!.calendarUsageConsent;
    await t.repos.users.ensure(U2);
    expect(await consent()).toBe(false);

    const denied = await t.start();
    await t.callback({ error: 'access_denied', state: denied.state }, denied.cookie);
    t.provider.state.exchangeError = new TokenRejectedError();
    await t.connect();
    t.provider.state.exchangeError = undefined;
    t.cipherState.encryptError = new ExternalApiError('kms', 'generateDataKey', 'timeout');
    await t.connect();
    t.cipherState.encryptError = undefined;
    expect(await consent()).toBe(false);

    expect(locationOf(await t.connect())).toBe(`${BASE}/settings?integration=connected`);
    expect(await consent()).toBe(true);
    // ほかの利用者の同意は変えない
    expect(await consent(U2)).toBe(false);

    // オフに戻した人が連携し直したときも、オンにする。解除ではオフに戻さない
    await t.repos.users.update(U1, { calendarUsageConsent: false });
    await t.connect('outlook');
    expect(await consent()).toBe(true);
    await t.call('DELETE', '/api/integrations/google');
    await t.call('DELETE', '/api/integrations/outlook');
    expect(await consent()).toBe(true);
  });

  it('同意を拒否したら denied。連携先は呼ばず、何も作らない', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    const response = await t.callback({ error: 'access_denied', state }, cookie);
    expect(response.statusCode).toBe(302);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=denied`);
    expect(t.provider.exchanges).toEqual([]);
    expect(await t.repos.calendarIntegrations.listByUser(U1)).toEqual([]);
  });

  it('state・Cookie が合わなければ error。連携先を呼ばず、何も作らない', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    const other = await t.start('outlook');
    const [cookieName, cookieValue] = cookie.split('=') as [string, string];
    const [body, signature] = cookieValue.split('.');
    const forged = Buffer.from(
      JSON.stringify({
        ...(JSON.parse(Buffer.from(body!, 'base64url').toString()) as object),
        u: U2,
      }),
    ).toString('base64url');
    const ok = { code: 'c', state };
    const cases: [string, Record<string, string>, string | undefined, CalendarProvider?][] = [
      ['中身を書き換えた Cookie', ok, `${cookieName}=${forged}.${signature}`],
      ['署名を変えた Cookie', ok, `${cookieName}=${body}.${'A'.repeat(43)}`],
      ['署名の無い Cookie', ok, `${cookieName}=${body}`],
      ['state なし', { code: 'c' }, cookie],
      ['別の開始の state', { code: 'c', state: other.state }, cookie],
      ['Cookie なし', ok, undefined],
      ['別の開始の Cookie', ok, other.cookie],
      [
        '別のプロバイダーへ付け替えた Cookie',
        ok,
        `__Host-oauth_n_outlook=${cookieValue}`,
        'outlook',
      ],
      ['code なし', { state }, cookie],
      ['拒否以外のエラー', { error: 'server_error', state }, cookie],
      ['Cookie の無い拒否', { error: 'access_denied', state }, undefined],
    ];
    for (const [name, query, cookieHeader, provider] of cases) {
      const response = await t.callback(query, cookieHeader, provider);
      expect(response.statusCode, name).toBe(302);
      expect(locationOf(response), name).toBe(`${BASE}/settings?integration=error`);
    }
    expect(t.provider.exchanges).toEqual([]);
    expect(await t.repos.calendarIntegrations.listByUser(U1)).toEqual([]);
    expect(await t.repos.calendarIntegrations.listByUser(U2)).toEqual([]);
  });

  it('10分を過ぎた state は error', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    t.advance(600_000);
    const response = await t.callback({ code: 'c', state }, cookie);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
    expect(t.provider.exchanges).toEqual([]);
  });

  it('交換の失敗・リフレッシュトークンなし・暗号化の失敗は error。連携の行を作らない', async () => {
    const t = await setup();
    const attempt = async () => {
      const { state, cookie } = await t.start();
      return locationOf(await t.callback({ code: 'AUTH-CODE-VALUE', state }, cookie));
    };
    t.provider.state.exchangeError = new TokenRejectedError();
    expect(await attempt()).toBe(`${BASE}/settings?integration=error`);
    t.provider.state.exchangeError = new ExternalApiError(
      'google-calendar',
      'exchangeCode',
      'timeout',
    );
    expect(await attempt()).toBe(`${BASE}/settings?integration=error`);
    t.provider.state.exchangeError = undefined;
    t.provider.state.tokens = { accessToken: 'ACCESS-TOKEN-VALUE', expiresInSeconds: 3600 };
    expect(await attempt()).toBe(`${BASE}/settings?integration=error`);
    t.provider.state.tokens = TOKENS;
    // 暗号化（KMS）の失敗
    t.cipherState.encryptError = new ExternalApiError(
      'kms',
      'generateDataKey',
      'http',
      400,
      undefined,
      'AccessDeniedException',
    );
    expect(await attempt()).toBe(`${BASE}/settings?integration=error`);
    expect(await t.repos.calendarIntegrations.listByUser(U1)).toEqual([]);
    expect(t.logs()).toContain('kms.generateDataKey failed: http 400');
    expect(t.logs()).toContain('google-calendar.exchangeCode failed: timeout');
    expect(t.logs()).toContain('no_refresh_token');
  });

  it('戻り先は固定。外から渡された URL へは飛ばさない', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    const extras = {
      redirect: 'https://evil.example.com/',
      redirect_uri: 'https://evil.example.com/',
      return_to: '//evil.example.com',
      next: 'https://evil.example.com/',
    };
    const failed = await t.callback({ ...extras, state: 'x' }, cookie);
    expect(locationOf(failed)).toBe(`${BASE}/settings?integration=error`);
    const succeeded = await t.callback({ ...extras, code: 'AUTH-CODE-VALUE', state }, cookie);
    expect(locationOf(succeeded)).toBe(`${BASE}/settings?integration=connected`);
  });

  it('知らないプロバイダーは 400。連携が使えない環境では error で戻す', async () => {
    const t = await setup({ configured: false });
    const invalid = await t.call('GET', '/api/integrations/yahoo/callback?code=c&state=s', {});
    expect(invalid.statusCode).toBe(400);
    const response = await t.callback({ code: 'c', state: 's' }, '__Host-oauth_n_google=abc');
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
  });

  it('ASCII 以外を含む state・Cookie でも 500 にせず、error で戻す', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    // 正しい state と文字数は同じで、バイト数が違う
    const response = await t.callback({ code: 'c', state: `あ${state.slice(1)}` }, cookie);
    expect(response.statusCode).toBe(302);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
    const nonAsciiCookie = await t.callback({ code: 'c', state }, `${cookie.split('=')[0]}=あ`);
    expect(nonAsciiCookie.statusCode).toBe(302);
    expect(t.provider.exchanges).toEqual([]);
  });

  it('連携先ごとに別の Cookie を使う（片方の開始が、もう片方を無効にしない）', async () => {
    const t = await setup();
    const google = await t.start('google');
    const outlook = await t.start('outlook');
    expect(google.cookie).toMatch(/^__Host-oauth_n_google=/);
    expect(outlook.cookie).toMatch(/^__Host-oauth_n_outlook=/);

    // Outlook の Cookie だけを付けた Google のコールバックは通さない
    const mismatched = await t.callback(
      { code: 'AUTH-CODE-VALUE', state: google.state },
      outlook.cookie,
    );
    expect(locationOf(mismatched)).toBe(`${BASE}/settings?integration=error`);
    expect(t.logs()).toContain('invalid_cookie');
    // 同じ値を、古い名前・Google の名前でない Cookie で送っても通さない
    const value = google.cookie.split('=')[1];
    for (const header of [`oauth_n=${value}`, `oauth_n_google=${value}`]) {
      const response = await t.callback({ code: 'AUTH-CODE-VALUE', state: google.state }, header);
      expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
    }
    expect(t.provider.exchanges).toEqual([]);

    // Outlook を始めたあとでも、Google のコールバックは成功する（ブラウザは両方の Cookie を送る）
    const both = `${outlook.cookie}; ${google.cookie}`;
    const done = await t.callback({ code: 'AUTH-CODE-VALUE', state: google.state }, both);
    expect(locationOf(done)).toBe(`${BASE}/settings?integration=connected`);
    const outlookDone = await t.callback(
      { code: 'AUTH-CODE-VALUE', state: outlook.state },
      both,
      'outlook',
    );
    expect(locationOf(outlookDone)).toBe(`${BASE}/settings?integration=connected`);
  });

  it('連携の行を作れなかったら（交換の間に退会）、error で戻し、何も残さない', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    t.provider.state.onExchange = () => t.repos.users.delete(U1);
    const response = await t.callback({ code: 'AUTH-CODE-VALUE', state }, cookie);
    expect(response.statusCode).toBe(302);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
    expect(t.provider.exchanges).toHaveLength(1);
    expect(await t.linked()).toBe(0);
  });

  it('連携を始めたあとで退会した利用者には、何も作らない', async () => {
    const t = await setup();
    const { state, cookie } = await t.start();
    await t.repos.users.delete(U1);
    const response = await t.callback({ code: 'AUTH-CODE-VALUE', state }, cookie);
    expect(locationOf(response)).toBe(`${BASE}/settings?integration=error`);
    expect(t.provider.exchanges).toEqual([]);
    expect(await t.linked()).toBe(0);
  });

  it('トークン・認可コード・state・署名の鍵を、ログにも応答にも出さない', async () => {
    const t = await setup();
    const { response: started, state, cookie } = await t.start();
    const responses = [
      started,
      await t.callback({ code: 'AUTH-CODE-VALUE', state }, cookie),
      await t.callback({ code: 'AUTH-CODE-VALUE', state }, undefined),
      await t.callback({ code: 'AUTH-CODE-VALUE', state: `${state}x` }, cookie),
      await t.call('GET', '/api/integrations'),
    ];
    const { tokenCiphertext } = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    // 解除のときの復号（KMS）の失敗
    t.cipherState.decryptError = new ExternalApiError('kms', 'decrypt', 'http', 500);
    responses.push(await t.call('DELETE', '/api/integrations/google'));
    const logs = t.logs();
    expect(logs).toContain('calendar token revoke failed');
    // 暗号文も、ログ・応答に出さない
    expect(logs).not.toContain(tokenCiphertext);
    expect(responses.map((r) => r.body).join()).not.toContain(tokenCiphertext);
    expect(logs).toContain('/api/integrations/google/callback');
    expect(logs).toContain('state_mismatch');
    expect(logs).not.toMatch(SECRET_VALUES);
    expect(logs).not.toContain(state);
    expect(logs).not.toContain(state.split('.')[1]);
    expect(logs).not.toContain(cookie.split('=')[1]);
    // 応答：state が出てよいのは、開始の応答（同意画面の URL）だけ
    for (const response of responses) {
      const text = response.body + JSON.stringify(response.headers);
      expect(text).not.toMatch(SECRET_VALUES);
      if (response !== started) expect(text).not.toContain(state);
    }
  });
});

describe('DELETE /api/integrations/{provider}（解除）', () => {
  it('連携先の許可を取り消し、連携の行（トークン）・取り込んだ予定を消して 204（IT-137）', async () => {
    const t = await setup();
    await t.connect();
    const integration = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    await t.repos.calendarEvents.upsertMany([
      {
        userId: U1,
        calendarIntegrationId: integration.id,
        externalEventId: 'e1',
        eventTitle: '定例',
        eventDate: '2026-11-25',
        startTime: NOW,
        endTime: NOW,
      },
    ]);
    const response = await t.call('DELETE', '/api/integrations/google');
    expect(response.statusCode).toBe(204);
    expect(t.provider.revoked).toEqual(['REFRESH-TOKEN-VALUE']);
    expect(await t.repos.calendarIntegrations.listByUser(U1)).toEqual([]);
    expect(await t.repos.calendarEvents.listByUserAndDate(U1, '2026-11-25')).toEqual([]);
    expect((await t.list()).map((i) => i.status)).toEqual(['not_connected', 'not_connected']);
  });

  it('未連携でも 204。知らないプロバイダーは 400。ほかの利用者の連携は消さない', async () => {
    const t = await setup();
    await t.connect();
    await t.repos.users.ensure(U2);
    expect((await t.call('DELETE', '/api/integrations/outlook')).statusCode).toBe(204);
    expect((await t.call('DELETE', '/api/integrations/google', auth(U2))).statusCode).toBe(204);
    expect((await t.call('DELETE', '/api/integrations/yahoo')).statusCode).toBe(400);
    expect((await t.list())[0]!.status).toBe('connected');
    expect(await t.tokens()).toBeDefined();
    expect(t.provider.revoked).toEqual([]);
  });

  it('連携先での取り消しに失敗しても・トークンを読めなくても、解除は 204 で行を消す', async () => {
    const t = await setup();
    const failures: (() => void)[] = [
      () => {
        t.provider.state.revokeError = new ExternalApiError(
          'google-calendar',
          'revoke',
          'http',
          400,
        );
      },
      // 復号（KMS）の一時的な失敗
      () => {
        t.cipherState.decryptError = new ExternalApiError('kms', 'decrypt', 'timeout');
      },
    ];
    for (const fail of failures) {
      await t.connect();
      fail();
      expect((await t.call('DELETE', '/api/integrations/google')).statusCode).toBe(204);
      expect((await t.list())[0]!.status).toBe('not_connected');
      t.provider.state.revokeError = undefined;
      t.cipherState.decryptError = undefined;
    }
    // 壊れた暗号文（読めない値）：取り消しは呼ばずに消す
    await t.connect();
    await t.repos.calendarIntegrations.update(U1, 'google', { tokenCiphertext: 'broken' });
    t.provider.revoked.length = 0;
    expect((await t.call('DELETE', '/api/integrations/google')).statusCode).toBe(204);
    expect(t.provider.revoked).toEqual([]);
    expect(await t.linked()).toBe(0);
  });

  it('取り消し（復号を含む）の応答が返らなくても、10秒で打ち切って解除する', async () => {
    const t = await setup();
    await t.connect();
    // KMS が応答しない
    t.cipherState.decryptHang = true;
    const startedAt = Date.now();
    expect((await t.call('DELETE', '/api/integrations/google')).statusCode).toBe(204);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(9900);
    expect(elapsed).toBeLessThan(11_500);
    expect(await t.linked()).toBe(0);
    expect(t.provider.revoked).toEqual([]);
    expect(t.logs()).toContain('"reason":"timeout"');
  }, 20_000);

  it.each([
    ['解除', '/api/integrations/google'],
    ['退会', '/api/account'],
  ])(
    '%s：復号が期限（10秒）より遅れて終わっても、そのあとで取り消しを呼ばない（その間の再連携の許可を消さない）',
    async (_name, url) => {
      const t = await setup();
      await t.connect();
      t.cipherState.decryptDelayMs = 10_300;
      expect((await t.call('DELETE', url)).statusCode).toBe(204);
      expect(await t.linked()).toBe(0);
      // 遅れていた復号が終わるまで待つ
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(t.provider.revoked).toEqual([]);
      expect(t.logs()).toContain('"reason":"timeout"');
      // 期限内に終わる遅れなら、これまでどおり取り消す
      t.cipherState.decryptDelayMs = 50;
      await t.repos.users.ensure(U1);
      await t.connect();
      expect((await t.call('DELETE', url)).statusCode).toBe(204);
      expect(t.provider.revoked).toEqual(['REFRESH-TOKEN-VALUE']);
    },
    40_000,
  );

  it('解除のあと、もう一度連携できる。連携日時は新しくなり、エラーの状態も戻る（IT-138）', async () => {
    const t = await setup();
    await t.connect();
    const first = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    await t.call('DELETE', '/api/integrations/google');
    t.advance(60_000);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(locationOf(await t.connect())).toBe(`${BASE}/settings?integration=connected`);
    const second = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    expect(second.connectedAt.getTime()).toBeGreaterThan(first.connectedAt.getTime());

    // 連携が切れた状態からの再連携（解除を挟まない）
    await t.repos.calendarIntegrations.update(U1, 'google', {
      status: 'error',
      lastError: 'token_rejected',
    });
    await t.connect();
    const third = (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!;
    expect(third).toMatchObject({ status: 'connected', lastError: null });
    // 連携のたびに暗号文が変わり、行は1つのまま（前のトークンは上書きで消える）
    expect(
      new Set([first.tokenCiphertext, second.tokenCiphertext, third.tokenCiphertext]).size,
    ).toBe(3);
    expect(third.id).toBe(second.id);
    expect(await t.linked()).toBe(1);
  });
});

describe('GET /api/calendar/events', () => {
  const seed = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.connect('google');
    await t.connect('outlook');
    const [google, outlook] = await t.repos.calendarIntegrations.listByUser(U1);
    const row = (calendarIntegrationId: number, id: string, date: string, extra: object = {}) => ({
      userId: U1,
      calendarIntegrationId,
      externalEventId: id,
      eventTitle: id,
      eventDate: date,
      startTime: new Date(`${date}T10:00:00+09:00`),
      endTime: new Date(`${date}T11:00:00+09:00`),
      ...extra,
    });
    await t.repos.calendarEvents.upsertMany([
      row(google!.id, 'yesterday', '2026-11-24'),
      row(google!.id, 'today-g', '2026-11-25', { location: '渋谷駅' }),
      row(outlook!.id, 'today-o', '2026-11-25', {
        isAllDay: true,
        startTime: new Date('2026-11-25T00:00:00+09:00'),
        endTime: new Date('2026-11-26T00:00:00+09:00'),
      }),
      row(google!.id, 'tomorrow', '2026-11-26'),
    ]);
  };

  it('再連携すると、前の連携の取り込み済みの予定を消し、最終取得の時刻を空に戻す。もう片方は残る', async () => {
    const t = await setup();
    await seed(t);
    await t.repos.users.update(U1, { calendarUsageConsent: true });
    await t.repos.calendarIntegrations.update(U1, 'google', { lastSyncedAt: NOW });
    await t.repos.calendarIntegrations.update(U1, 'outlook', { lastSyncedAt: NOW });
    const ids = async () =>
      ((await t.call('GET', '/api/calendar/events')).json().items as { title: string }[]).map(
        (e) => e.title,
      );
    expect((await ids()).sort()).toEqual(['today-g', 'today-o']);

    // 解除を挟まずに、別のアカウントで連携し直す
    expect(locationOf(await t.connect('google'))).toBe(`${BASE}/settings?integration=connected`);
    expect(await ids()).toEqual(['today-o']);
    const [google, outlook] = await t.repos.calendarIntegrations.listByUser(U1);
    // 昨日・明日の分も残さない
    expect(
      await conn.db
        .select()
        .from(calendarEvent)
        .where(eq(calendarEvent.calendarIntegrationId, google!.id)),
    ).toEqual([]);
    expect(google!.lastSyncedAt).toBeNull();
    expect(outlook!.lastSyncedAt).toEqual(NOW);
    const listed = await t.call('GET', '/api/integrations');
    expect(schemaErrors('IntegrationList', listed.json())).toEqual([]);
  });

  it('同意が OFF なら空', async () => {
    const t = await setup();
    await seed(t);
    // 連携でオンになった同意を、設定でオフに戻した
    await t.repos.users.update(U1, { calendarUsageConsent: false });
    expect((await t.call('GET', '/api/calendar/events')).json()).toEqual({ items: [] });
  });

  it('同意が ON なら、保存済みの今日の分だけを返す（昨日・明日は出さない。IT-141）', async () => {
    const t = await setup();
    await seed(t);
    await t.repos.users.update(U1, { calendarUsageConsent: true });
    const response = await t.call('GET', '/api/calendar/events');
    expect(schemaErrors('CalendarEventList', response.json())).toEqual([]);
    expect(response.json().items).toMatchObject([
      {
        provider: 'outlook',
        title: 'today-o',
        isAllDay: true,
        startTime: '2026-11-25T00:00:00+09:00',
        endTime: '2026-11-26T00:00:00+09:00',
        location: null,
      },
      {
        provider: 'google',
        title: 'today-g',
        isAllDay: false,
        startTime: '2026-11-25T10:00:00+09:00',
        endTime: '2026-11-25T11:00:00+09:00',
        location: '渋谷駅',
      },
    ]);
    // ここでは連携先へ取りにいかない。ほかの利用者には見えない
    expect(
      (await t.repos.calendarIntegrations.findByProvider(U1, 'google'))!.lastSyncedAt,
    ).toBeNull();
    await t.repos.users.ensure(U2);
    await t.repos.users.update(U2, { calendarUsageConsent: true });
    expect((await t.call('GET', '/api/calendar/events', auth(U2))).json()).toEqual({ items: [] });
  });
});

describe('計画生成・退会とのつながり', () => {
  const options = async () => {
    const response = await app!.inject({
      method: 'POST',
      url: '/agent/plans',
      headers: auth(),
      payload: { inputText: INPUT },
    });
    return response.json() as {
      warnings: string[];
      clarification: { options: { label: string }[] } | null;
    };
  };
  const EVENT: ProviderEvent = {
    id: 'g1',
    title: '歯医者',
    isAllDay: false,
    start: new Date('2026-11-25T19:00:00+09:00'),
    end: new Date('2026-11-25T20:00:00+09:00'),
    location: '新宿駅',
  };

  it('計画を作るたびに連携先から取り直し、取った予定が計画に入る（IT-050・070）', async () => {
    const t = await setup();
    await t.connect();
    await t.repos.users.update(U1, { calendarUsageConsent: true });
    t.provider.state.events = [EVENT];
    const first = await options();
    expect(first.clarification!.options.map((o) => o.label)).toContain('歯医者');
    expect((await t.list())[0]!.lastSyncedAt).toBe('2026-11-25T09:00:00+09:00');

    // 連携先で予定が消えたら、次の計画には入らない（保存済みの内容に頼らない）
    t.provider.state.events = [];
    const second = await options();
    expect(second.clarification?.options.map((o) => o.label) ?? []).not.toContain('歯医者');
  });

  it('同意が OFF なら、連携していても連携先を呼ばず、予定を使わない', async () => {
    const t = await setup();
    await t.connect();
    // 連携でオンになった同意を、設定でオフに戻した
    await t.repos.users.update(U1, { calendarUsageConsent: false });
    t.provider.state.events = [EVENT];
    t.provider.state.listError = new Error('呼ばれないはず');
    const plan = await options();
    expect(plan.warnings).toEqual([]);
    expect((await t.list())[0]!.lastSyncedAt).toBeNull();
  });

  it('トークンが拒否されたら、予定なしで計画を作り、連携は error になる（IT-140）', async () => {
    const t = await setup();
    await t.connect();
    await t.repos.users.update(U1, { calendarUsageConsent: true });
    t.provider.state.listError = new TokenRejectedError();
    const plan = await options();
    expect(plan.warnings).toEqual([
      'カレンダーの予定を取得できなかったため、予定なしで計画を作りました',
    ]);
    expect((await t.list())[0]!.status).toBe('error');
  });

  it('連携が切れたら、その連携の予定を GET /api/calendar/events に出さない', async () => {
    const t = await setup();
    await t.connect('google');
    await t.connect('outlook');
    await t.repos.users.update(U1, { calendarUsageConsent: true });
    const titles = async () =>
      ((await t.call('GET', '/api/calendar/events')).json().items as { title: string }[]).map(
        (e) => e.title,
      );
    // Google・Outlook とも同じ代用品を使うので、どちらにも同じ予定が入る
    t.provider.state.events = [{ ...EVENT, start: NOW, end: new Date(NOW.getTime() + 3600_000) }];
    await options();
    expect(await titles()).toEqual(['歯医者', '歯医者']);

    // Google のトークンが読めなくなった（＝再連携が要る）。Outlook は取れる
    await t.repos.calendarIntegrations.update(U1, 'google', { tokenCiphertext: 'broken' });
    const plan = await options();
    expect(plan.warnings).toEqual([]);
    expect((await t.list()).map((i) => i.status)).toEqual(['error', 'connected']);
    const events = (await t.call('GET', '/api/calendar/events')).json().items as {
      provider: string;
    }[];
    expect(events.map((e) => e.provider)).toEqual(['outlook']);
  });

  it('退会すると、Google 側の許可を取り消してから、その利用者のトークン（連携の行）を消す', async () => {
    const t = await setup();
    await t.connect('google');
    await t.connect('outlook');
    const seen: { actions: string[]; linked: number }[] = [];
    const { revoke } = t.provider.client;
    t.provider.client.revoke = async (token) => {
      // 取り消しの時点：ログインの確認は済み、DB・Cognito はまだ消していない
      seen.push({ actions: [...t.cognito.actions], linked: await t.linked() });
      await revoke!(token);
    };
    const response = await t.call('DELETE', '/api/account');
    expect(response.statusCode).toBe(204);
    // 取り消すのは Google だけ（Microsoft には取り消しの API が無い）。リフレッシュトークンを渡す
    expect(t.provider.revoked).toEqual(['REFRESH-TOKEN-VALUE']);
    expect(seen).toEqual([{ actions: [`checkToken:${U1}:token-${U1}`], linked: 2 }]);
    expect(await t.linked()).toBe(0);
    expect(t.cognito.actions.at(-1)).toBe(`deleteUser:${U1}:token-${U1}`);
  });

  it('退会：Outlook だけの連携・連携なしでは、取り消しを呼ばない', async () => {
    const t = await setup();
    await t.connect('outlook');
    expect((await t.call('DELETE', '/api/account')).statusCode).toBe(204);
    expect(t.provider.revoked).toEqual([]);
    expect(await t.linked()).toBe(0);
  });

  it('退会：ログインが切れていれば 401 で、取り消しも呼ばない', async () => {
    const t = await setup();
    await t.connect('google');
    t.cognito.state.failWith = new CognitoTokenRejectedError('NotAuthorizedException');
    t.cognito.state.failOn = 'checkToken';
    expect((await t.call('DELETE', '/api/account')).statusCode).toBe(401);
    expect(t.provider.revoked).toEqual([]);
    expect(await t.linked()).toBe(1);
  });

  it('退会：取り消しの失敗・トークンを読めない・KMS の失敗でも、退会は成功する。ログに値を出さない', async () => {
    const cases: [string, (t: Awaited<ReturnType<typeof setup>>) => unknown, string?][] = [
      [
        '連携先の失敗',
        (t) => {
          t.provider.state.revokeError = new ExternalApiError(
            'google-calendar',
            'revoke',
            'http',
            400,
          );
        },
        'google-calendar.revoke failed: http 400',
      ],
      [
        'KMS の失敗',
        (t) => {
          t.cipherState.decryptError = new ExternalApiError('kms', 'decrypt', 'timeout');
        },
        'kms.decrypt failed: timeout',
      ],
      [
        '読めない値',
        (t) => t.repos.calendarIntegrations.update(U1, 'google', { tokenCiphertext: 'broken' }),
      ],
    ];
    for (const [name, arrange, logged] of cases) {
      const t = await setup();
      await t.connect('google');
      await arrange(t);
      expect((await t.call('DELETE', '/api/account')).statusCode, name).toBe(204);
      expect(await t.linked(), name).toBe(0);
      expect(t.cognito.actions.at(-1), name).toBe(`deleteUser:${U1}:token-${U1}`);
      if (logged) {
        expect(t.logs(), name).toContain('calendar token revoke failed');
        expect(t.logs(), name).toContain(logged);
      }
      expect(t.logs(), name).not.toMatch(SECRET_VALUES);
      await app!.close();
      app = undefined;
      await clean();
    }
  });

  it('退会：取り消しの応答が返らなくても、10秒で打ち切って退会を続ける', async () => {
    const t = await setup();
    await t.connect('google');
    t.provider.client.revoke = () => new Promise(() => {});
    const startedAt = Date.now();
    expect((await t.call('DELETE', '/api/account')).statusCode).toBe(204);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(9900);
    expect(elapsed).toBeLessThan(11_500);
    expect(await t.linked()).toBe(0);
    expect(t.logs()).toContain('"reason":"timeout"');
  }, 20_000);
});

describe('OAuth クライアントが未登録の環境（実物の組み立て）', () => {
  it('サーバは起動し、「連携する」だけが 501。一覧・予定・計画はこれまでどおり動く', async () => {
    const repos = repositories(conn.db);
    await repos.users.ensure(U1);
    await repos.users.update(U1, {
      homeLatitude: HOME.lat,
      homeLongitude: HOME.lng,
      calendarUsageConsent: true,
    });
    const requested: string[] = [];
    const failures: object[] = [];
    const kmsCalls: object[] = [];
    // Secrets Manager の代用：何も登録されていない
    const integrations = createCalendarDeps(
      {
        MOCK_EXTERNAL: false,
        INTEGRATION_KMS_KEY_ID: 'arn:aws:kms:ap-northeast-1:123456789012:key/test',
        GOOGLE_OAUTH_SECRET_NAME: 'ai-schedule-app/google-oauth-client',
        MS_OAUTH_SECRET_NAME: 'ai-schedule-app/microsoft-oauth-client',
        AWS_REGION: 'ap-northeast-1',
      },
      conn.db,
      {
        secretsClient: {
          async send(command) {
            requested.push((command as { input: { SecretId: string } }).input.SecretId);
            throw Object.assign(new Error('not found'), {
              name: 'ResourceNotFoundException',
              $metadata: { httpStatusCode: 400 },
            });
          },
        },
        kmsClient: {
          async send(command) {
            kmsCalls.push(command);
            throw new Error('呼ばれないはず');
          },
        },
        onFailure: (failure) => failures.push(failure),
      },
    );
    expect(integrations).toBeDefined();
    app = await buildApp({
      config,
      verifier: fakeVerifier,
      records: { db: conn.db },
      plans: {
        db: conn.db,
        ai: fakeAi({}).ai,
        googleMaps: fakeMaps().maps,
        navitime: fakeNavitime,
        now: () => NOW,
      },
      integrations,
      logger: false,
    });
    const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
      app!.inject({ method, url, headers: auth(), payload });

    for (const provider of ['google', 'outlook']) {
      const response = await call('POST', `/api/integrations/${provider}`);
      expect(response.statusCode).toBe(501);
      expect(response.json().error.code).toBe('FEATURE_DISABLED');
    }
    // 60 秒は読み直さない（2回押しても、Secrets Manager は1回ずつ）
    await call('POST', '/api/integrations/google');
    expect(requested).toEqual([
      'ai-schedule-app/google-oauth-client',
      'ai-schedule-app/microsoft-oauth-client',
    ]);
    expect(failures).toEqual([
      { provider: 'google', reason: 'oauth_client_not_found' },
      { provider: 'outlook', reason: 'oauth_client_not_found' },
    ]);

    expect((await call('GET', '/api/health')).statusCode).toBe(200);
    expect((await call('GET', '/api/integrations')).json().items).toHaveLength(2);
    expect((await call('GET', '/api/calendar/events')).json()).toEqual({ items: [] });
    const plan = await call('POST', '/agent/plans', { inputText: INPUT });
    expect(plan.statusCode).toBe(201);
    expect(plan.json().warnings).toEqual([]);
    // 起動・一覧・計画（連携なし）では、KMS を呼ばない
    expect(kmsCalls).toEqual([]);
  });

  it('設定が無い環境（手元）では、連携に使うものを作らない。モックのときは実物を呼ばない', async () => {
    const base = {
      MOCK_EXTERNAL: false,
      INTEGRATION_KMS_KEY_ID: undefined,
      GOOGLE_OAUTH_SECRET_NAME: undefined,
      MS_OAUTH_SECRET_NAME: undefined,
      AWS_REGION: 'ap-northeast-1',
    };
    expect(createCalendarDeps(base, conn.db)).toBeUndefined();
    expect(
      createCalendarDeps({ ...base, INTEGRATION_KMS_KEY_ID: 'key' }, undefined),
    ).toBeUndefined();
    const unreachable = {
      send: async () => {
        throw new Error('呼ばれないはず');
      },
    };
    const mock = createCalendarDeps(
      { ...base, MOCK_EXTERNAL: true, INTEGRATION_KMS_KEY_ID: 'key' },
      conn.db,
      { secretsClient: unreachable, kmsClient: unreachable },
    );
    const aad = tokenAad('u', 'google');
    const tokens = { refreshToken: 'R', accessToken: 'A', expiresAt: NOW.toISOString() };
    expect(await mock!.cipher.decrypt(await mock!.cipher.encrypt(tokens, aad), aad)).toEqual(
      tokens,
    );
  });
});
