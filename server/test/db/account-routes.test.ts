/**
 * 退会の API を、実際の DB で確かめる。Cognito・シークレットは代用品。
 * 削除は実際にコミットするので、useTestDb（テストごとの巻き戻し）は使わず、
 * このファイル専用の利用者 ID を使って、終わったら消す。
 */
import { eq, is, like, Table, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CognitoTokenRejectedError } from '../../src/adapters/cognito.js';
import { ExternalApiError } from '../../src/adapters/http.js';
import { memoryIntegrationSecrets } from '../../src/adapters/integration-secrets.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createDb, type Db, type DbConnection } from '../../src/db/client.js';
import { repositories } from '../../src/db/repositories/index.js';
import * as schema from '../../src/db/schema.js';
import { fakeCognito, fakeVerifier } from '../helpers/route-app.js';
import { testDatabaseUrl } from '../helpers/test-db.js';

const config = loadConfig({ NODE_ENV: 'test' });
const U1 = 'account-test-user-1';
const U2 = 'account-test-user-2';
/** 最初に、トークンが Cognito に通るかを確かめた記録 */
const CHECKED = `checkToken:${U1}:token-${U1}`;
const SECRET = `secrets:integration/${U1}/google`;
const auth = (userId = U1) => ({ authorization: `Bearer token-${userId}` });

let conn: DbConnection;
let app: FastifyInstance | undefined;
/** このファイルの利用者を消す（途中で止まった前回の残りも消す） */
const clean = () => conn.db.delete(schema.user).where(like(schema.user.id, 'account-test-%'));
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

/** 利用者に、全種類の関連データを1件ずつ持たせる。計画の ID を返す */
async function seedEverything(userId: string): Promise<number> {
  const repos = repositories(conn.db);
  await repos.users.ensure(userId);
  const plan = await repos.plans.create({ userId, inputText: '用事', targetDate: '2026-11-10' });
  const time = new Date('2026-11-10T13:00:00+09:00');
  await repos.planItems.insertMany([
    {
      planId: plan.id,
      sequence: 1,
      slotType: 'DEPARTURE',
      itemType: 'departure',
      title: '出発',
      startTime: time,
      endTime: time,
    },
  ]);
  await repos.slotEvaluations.insertMany([
    { planId: plan.id, slotType: 'MAIN', slotName: '用事', evaluationOrder: 1, isEvaluated: true },
  ]);
  await repos.agentSessions.insert({
    planId: plan.id,
    sessionType: 'compose',
    inputSummary: '入力',
    outputSummary: '出力',
  });
  await repos.departureLogs.insert({
    userId,
    planId: plan.id,
    plannedDepartureTime: time,
    actualDepartureTime: time,
    preparationTimeMinutes: 30,
  });
  await repos.routines.create({ userId, routineName: 'ジム' });
  await repos.memos.create({ userId, memoText: '牛乳' });
  const integration = await repos.calendarIntegrations.upsert({
    userId,
    provider: 'google',
    secretName: `integration/${userId}/google`,
  });
  await repos.calendarEvents.upsertMany([
    {
      userId,
      calendarIntegrationId: integration.id,
      externalEventId: 'e1',
      eventTitle: '定例',
      eventDate: '2026-11-10',
      startTime: time,
      endTime: time,
    },
  ]);
  await repos.pointPrograms.set(userId, 'ponta', true);
  await repos.generationQuotas.increment(userId, '2026-11-10');
  return plan.id;
}

/**
 * テーブルごとの、その利用者の行数。schema.ts の全テーブルを調べるので、テーブルを足したら
 * seedEverything にも足す（足し忘れると「退会の前に行がある」の確認で落ちる）。
 */
async function rowCounts(userId: string, planId: number): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const [name, table] of Object.entries(schema)) {
    if (!is(table, Table)) continue;
    const columns = table as unknown as Record<string, Parameters<typeof eq>[0]>;
    let own: SQL;
    if (name === 'user') own = eq(schema.user.id, userId);
    else if (columns.userId) own = eq(columns.userId, userId);
    else if (columns.planId) own = eq(columns.planId, planId);
    else throw new Error(`${name} が、どの利用者の行かを見分けられません`);
    counts[name] = await conn.db.$count(table, own);
  }
  return counts;
}
const total = (counts: Record<string, number>) =>
  Object.values(counts).reduce((sum, count) => sum + count, 0);

async function setup(db: Db = conn.db) {
  const cognito = fakeCognito();
  const state: { secretsFail?: Error } = {};
  app = await buildApp({
    config,
    verifier: fakeVerifier,
    cognito: cognito.client,
    records: { db },
    integrations: {
      db,
      provider: async () => undefined,
      secrets: {
        ...memoryIntegrationSecrets(),
        async delete(name) {
          cognito.actions.push(`secrets:${name}`);
          if (state.secretsFail) throw state.secretsFail;
        },
      },
    },
    logger: false,
  });
  const remove = (userId = U1) =>
    app!.inject({ method: 'DELETE', url: '/api/account', headers: auth(userId) });
  return { cognito, state, remove };
}

describe('退会（DELETE /api/account）', () => {
  it('全テーブルから利用者の行を消し、トークンの確認・シークレット・DB・Cognito の順に呼ぶ。別の利用者は残る（IT-143）', async () => {
    const planId = await seedEverything(U1);
    const otherPlanId = await seedEverything(U2);
    const before = await rowCounts(U1, planId);
    // どのテーブルにも、消す対象の行がある
    expect(Object.entries(before).filter(([, count]) => count === 0)).toEqual([]);
    const other = await rowCounts(U2, otherPlanId);

    const { remove, cognito } = await setup();
    const res = await remove();
    expect(res.statusCode).toBe(204);
    expect(total(await rowCounts(U1, planId))).toBe(0);
    expect(await rowCounts(U2, otherPlanId)).toEqual(other);
    // シークレットは、連携の行にある名前で消す（その利用者の分だけ）
    expect(cognito.actions).toEqual([CHECKED, SECRET, `deleteUser:${U1}:token-${U1}`]);
  });

  it('トークンが失効していたら 401 で、何も消さない（全端末ログアウトの後の退会）', async () => {
    const planId = await seedEverything(U1);
    const before = await rowCounts(U1, planId);
    const { remove, cognito } = await setup();
    cognito.state.failWith = new CognitoTokenRejectedError('NotAuthorizedException');
    cognito.state.failOn = 'checkToken';

    expect((await remove()).statusCode).toBe(401);
    expect(await rowCounts(U1, planId)).toEqual(before);
    expect(cognito.actions).toEqual([CHECKED]);
  });

  it('DB の削除に失敗したら 500 で、行は全部残り、Cognito は消さない。やり直せる（IT-145）', async () => {
    const planId = await seedEverything(U1);
    const before = await rowCounts(U1, planId);
    // 削除のあと、確定の前に失敗させる（ほかの操作は、そのまま通す）
    const failing = new Proxy(conn.db, {
      get: (target, key) =>
        key === 'transaction'
          ? (run: Parameters<Db['transaction']>[0]) =>
              target.transaction(async (tx) => {
                await run(tx);
                throw new Error('テスト用の失敗');
              })
          : Reflect.get(target, key, target),
    });

    const { remove, cognito } = await setup(failing);
    expect((await remove()).statusCode).toBe(500);
    expect(await rowCounts(U1, planId)).toEqual(before);
    // 連携の行が残っているので、次の退会でもシークレットの名前が分かる
    expect(cognito.actions).toEqual([CHECKED, SECRET]);
    expect((await remove()).statusCode).toBe(500);
    expect(cognito.actions).toEqual([CHECKED, SECRET, CHECKED, SECRET]);
  });

  it('シークレット・Cognito で失敗したらエラーを返し、もう一度呼ぶと残りが消える', async () => {
    const planId = await seedEverything(U1);
    const before = await rowCounts(U1, planId);
    const { remove, cognito, state } = await setup();

    state.secretsFail = new Error('テスト用の失敗');
    expect((await remove()).statusCode).toBe(500);
    // シークレットを消せないうちは、DB（保存先の名前を持つ連携の行）を消さない
    expect(await rowCounts(U1, planId)).toEqual(before);
    expect(cognito.actions).toEqual([CHECKED, SECRET]);

    state.secretsFail = undefined;
    cognito.state.failWith = new ExternalApiError('cognito', 'delete_user', 'timeout');
    cognito.state.failOn = 'deleteUser';
    expect((await remove()).statusCode).toBe(502);
    // DB は消えている。Cognito の利用者は残っている（ログインし直せる）
    expect(total(await rowCounts(U1, planId))).toBe(0);

    cognito.state.failWith = undefined;
    expect((await remove()).statusCode).toBe(204);
    expect(cognito.actions.at(-1)).toBe(`deleteUser:${U1}:token-${U1}`);
    // 行が消えたあとのやり直しでは、シークレットは空振り（もう消してある）
    expect(cognito.actions.filter((a) => a === SECRET)).toHaveLength(2);
  });

  it('行の無い利用者（まだ何も保存していない）も退会できる', async () => {
    const { remove, cognito } = await setup();
    expect((await remove()).statusCode).toBe(204);
    expect(cognito.actions).toEqual([CHECKED, `deleteUser:${U1}:token-${U1}`]);
  });
});
