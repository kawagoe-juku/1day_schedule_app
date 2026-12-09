/**
 * 設定の API を、実際の DB で確かめる。
 * ポイントの保存は実際にコミットするので、useTestDb（テストごとの巻き戻し）は使わず、
 * このファイル専用の利用者 ID を使って、終わったら消す。
 */
import { like } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadContext } from '../../src/agent/context.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createDb, type DbConnection } from '../../src/db/client.js';
import { repositories } from '../../src/db/repositories/index.js';
import { user } from '../../src/db/schema.js';
import { schemaErrors } from '../helpers/openapi.js';
import { fakeVerifier } from '../helpers/route-app.js';
import { testDatabaseUrl } from '../helpers/test-db.js';

const config = loadConfig({ NODE_ENV: 'test' });
const U1 = 'settings-test-user-1';
const U2 = 'settings-test-user-2';
const auth = (userId = U1) => ({ authorization: `Bearer token-${userId}` });

let conn: DbConnection;
let app: FastifyInstance | undefined;
/** このファイルの利用者を消す（途中で止まった前回の残りも消す） */
const clean = () => conn.db.delete(user).where(like(user.id, 'settings-test-%'));
beforeAll(async () => {
  conn = createDb(testDatabaseUrl(), { maxConnections: 3 });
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

const send = async (method: 'GET' | 'PUT', url: string, payload?: object, headers = auth()) => {
  app ??= await buildApp({
    config,
    verifier: fakeVerifier,
    records: { db: conn.db },
    logger: false,
  });
  return app.inject({ method, url, headers, payload });
};
const enabledCodes = async (headers = auth()) =>
  (
    (await send('GET', '/api/point-programs', undefined, headers)).json().items as {
      programCode: string;
      isEnabled: boolean;
    }[]
  )
    .filter((item) => item.isEnabled)
    .map((item) => item.programCode);

describe('設定の API（実際の DB に保存する）', () => {
  it('プライバシー：既定はすべて OFF。保存すると、次の取得に出る（IT-135）', async () => {
    const first = await send('GET', '/api/privacy-settings');
    expect(first.statusCode).toBe(200);
    expect(schemaErrors('PrivacySettings', first.json())).toEqual([]);
    expect(first.json()).toEqual({
      memoUsageConsent: false,
      locationUsageConsent: false,
      calendarUsageConsent: false,
    });

    const body = {
      memoUsageConsent: true,
      locationUsageConsent: false,
      calendarUsageConsent: true,
    };
    const saved = await send('PUT', '/api/privacy-settings', body);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual(body);
    expect((await send('GET', '/api/privacy-settings')).json()).toEqual(body);
    // 別の利用者の設定は変わらない
    expect((await send('GET', '/api/privacy-settings', undefined, auth(U2))).json()).toMatchObject({
      memoUsageConsent: false,
    });
  });

  it('メモの同意を ON にすると、計画生成がメモを読む', async () => {
    const repos = repositories(conn.db);
    await repos.users.ensure(U1);
    await repos.memos.create({ userId: U1, memoText: '牛乳' });
    const memos = async () =>
      (await loadContext(repos, { list: async () => [] }, U1, new Date())).memos;
    expect(await memos()).toEqual([]);

    await send('PUT', '/api/privacy-settings', {
      memoUsageConsent: true,
      locationUsageConsent: false,
      calendarUsageConsent: false,
    });
    expect(await memos()).toEqual(['牛乳']);
  });

  it('ポイント：6種類を決まった順で返す。既定はすべて無効', async () => {
    const res = await send('GET', '/api/point-programs');
    expect(res.statusCode).toBe(200);
    expect(schemaErrors('PointProgramList', res.json())).toEqual([]);
    const items = res.json().items as Record<string, unknown>[];
    expect(items.map((item) => item.programCode)).toEqual([
      'rakuten',
      'vpoint',
      'dpoint',
      'ponta',
      'waon',
      'nanaco',
    ]);
    expect(items.every((item) => item.isEnabled === false)).toBe(true);
    expect(items[3]).toMatchObject({ programName: 'Ponta' });
    expect(items[3]?.storeChains).toContain('ローソン');
  });

  it('ポイント：有効にしたものだけが有効になり、外したものは無効に戻る（IT-134）', async () => {
    const saved = await send('PUT', '/api/point-programs', {
      enabledProgramCodes: ['nanaco', 'ponta'],
    });
    expect(saved.statusCode).toBe(200);
    expect(schemaErrors('PointProgramList', saved.json())).toEqual([]);
    expect(await enabledCodes()).toEqual(['ponta', 'nanaco']);

    await send('PUT', '/api/point-programs', { enabledProgramCodes: ['ponta', 'dpoint'] });
    expect(await enabledCodes()).toEqual(['dpoint', 'ponta']);
    // 計画生成が読む「有効なコード」も同じになる
    const ctx = await loadContext(repositories(conn.db), { list: async () => [] }, U1, new Date());
    expect([...ctx.programs].sort()).toEqual(['dpoint', 'ponta']);

    await send('PUT', '/api/point-programs', { enabledProgramCodes: [] });
    expect(await enabledCodes()).toEqual([]);
    // 別の利用者の設定は変わらない
    await send('PUT', '/api/point-programs', { enabledProgramCodes: ['waon'] }, auth(U2));
    expect(await enabledCodes()).toEqual([]);
    expect(await enabledCodes(auth(U2))).toEqual(['waon']);
  });

  it('通知：保存できるが、配信は常に「できない」', async () => {
    const first = await send('GET', '/api/notification-settings');
    expect(schemaErrors('NotificationSettings', first.json())).toEqual([]);
    expect(first.json()).toEqual({ notificationEnabled: false, deliveryAvailable: false });

    const saved = await send('PUT', '/api/notification-settings', { notificationEnabled: true });
    expect(saved.json()).toEqual({ notificationEnabled: true, deliveryAvailable: false });
    expect((await send('GET', '/api/notification-settings')).json()).toEqual(saved.json());
  });
});
