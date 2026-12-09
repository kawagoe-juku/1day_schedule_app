/**
 * カレンダーの取り込みを、実際の DB で確かめる（連携先とシークレットは代用品。実物は呼ばない）。
 * 取り込みは実際にコミットするので、useTestDb（テストごとの巻き戻し）は使わず、
 * このファイル専用の利用者 ID を使って、終わったら消す。
 */
import { createHash } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  TokenRejectedError,
  type CalendarProviderClient,
  type ProviderEvent,
} from '../../src/adapters/calendar-provider.js';
import { ExternalApiError } from '../../src/adapters/http.js';
import { localTokenCipher, tokenAad, type StoredTokens } from '../../src/adapters/token-cipher.js';
import { syncCalendars, syncedCalendar, type CalendarDeps } from '../../src/calendar-sync.js';
import { createDb, type DbConnection } from '../../src/db/client.js';
import type { CalendarProvider } from '../../src/db/repositories/calendar-integration-repository.js';
import { repositories } from '../../src/db/repositories/index.js';
import { calendarEvent, user } from '../../src/db/schema.js';
import { testDatabaseUrl } from '../helpers/test-db.js';

const U1 = 'calsync-test-user-1';
const U2 = 'calsync-test-user-2';
const NOW = new Date('2026-12-09T09:00:00+09:00');
const DATES = ['2026-12-09', '2026-12-10'];
const jst = (time: string) => new Date(`${time}:00+09:00`);
const event = (id: string, start: string, end: string, extra: Partial<ProviderEvent> = {}) => ({
  id,
  title: id,
  isAllDay: false,
  start: jst(start),
  end: jst(end),
  ...extra,
});

let conn: DbConnection;
const clean = () => conn.db.delete(user).where(like(user.id, 'calsync-test-%'));
beforeAll(async () => {
  conn = createDb(testDatabaseUrl(), { maxConnections: 3 });
  await clean();
});
afterEach(clean);
afterAll(async () => {
  await conn.close();
});

/** 連携先の代用：返す予定・失敗を差し替えられ、呼ばれた内容を記録する */
function fakeProvider() {
  const state = {
    events: [] as ProviderEvent[],
    listError: undefined as Error | undefined,
    refreshError: undefined as Error | undefined,
    refreshed: { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 } as {
      accessToken: string;
      refreshToken?: string;
      expiresInSeconds: number;
    },
  };
  const calls: string[] = [];
  const client: CalendarProviderClient = {
    scope: 'test',
    signingKey: 'key',
    authorizationUrl: () => '',
    exchangeCode: async () => ({ accessToken: '', expiresInSeconds: 0 }),
    async refresh(refreshToken) {
      calls.push(`refresh ${refreshToken}`);
      if (state.refreshError) throw state.refreshError;
      return state.refreshed;
    },
    async listEvents(accessToken, from, to) {
      calls.push(`list ${accessToken} ${from.toISOString()} ${to.toISOString()}`);
      if (state.listError) throw state.listError;
      return state.events;
    },
  };
  return { client, state, calls };
}

async function setup(providers: CalendarProvider[] = ['google']) {
  const repos = repositories(conn.db);
  await repos.users.ensure(U1);
  const cipher = localTokenCipher();
  const fakes = { google: fakeProvider(), outlook: fakeProvider() };
  const failures: { provider: string; reason: string }[] = [];
  const encrypted = (provider: CalendarProvider, value: StoredTokens, userId = U1) =>
    cipher.encrypt(value, tokenAad(userId, provider));
  for (const provider of providers) {
    await repos.calendarIntegrations.upsert({
      userId: U1,
      provider,
      tokenCiphertext: await encrypted(provider, {
        refreshToken: 'REFRESH',
        accessToken: 'ACCESS',
        expiresAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
      }),
    });
  }
  /** 保存済みのトークンを差し替える（連携し直しではない。連携日時は変えない） */
  const setTokens = async (provider: CalendarProvider, value: StoredTokens) =>
    repos.calendarIntegrations.update(U1, provider, {
      tokenCiphertext: await encrypted(provider, value),
    });
  /** 保存済みのトークン（復号したもの） */
  const tokens = async (provider: CalendarProvider) => {
    const row = await repos.calendarIntegrations.findByProvider(U1, provider);
    return row && cipher.decrypt(row.tokenCiphertext, tokenAad(U1, provider));
  };
  /** 連携し直す（コールバックと同じく、行を上書きする。解除を挟むなら先に行を消す） */
  const relink = async (provider: CalendarProvider, value: StoredTokens, unlinkFirst = false) => {
    if (unlinkFirst) await repos.calendarIntegrations.delete(U1, provider);
    // 連携日時がミリ秒まで同じにならないよう、少し待つ
    await new Promise((resolve) => setTimeout(resolve, 3));
    await repos.calendarIntegrations.upsert({
      userId: U1,
      provider,
      tokenCiphertext: await encrypted(provider, value),
    });
  };
  const deps: CalendarDeps = {
    db: conn.db,
    cipher,
    provider: async (p) => fakes[p].client,
    now: () => NOW,
    onFailure: (f) => failures.push(f),
  };
  const rows = async (date: string) =>
    (await repos.calendarEvents.listByUserAndDate(U1, date)).map((e) => ({
      id: e.externalEventId,
      title: e.eventTitle,
      allDay: e.isAllDay,
      start: e.startTime.toISOString(),
      end: e.endTime.toISOString(),
      location: e.location,
    }));
  const integration = (provider: CalendarProvider = 'google') =>
    repos.calendarIntegrations.findByProvider(U1, provider);
  return {
    repos,
    cipher,
    encrypted,
    setTokens,
    tokens,
    relink,
    deps,
    failures,
    rows,
    integration,
    ...fakes,
  };
}

describe('カレンダーの取り込み', () => {
  it('今日 0:00〜明後日 0:00（日本時間）を取り、今日・明日の行にする。最終取得の時刻を残す', async () => {
    const t = await setup();
    t.google.state.events = [
      event('e1', '2026-12-09T10:00', '2026-12-09T11:00', { title: '定例', location: '渋谷駅' }),
      event('e2', '2026-12-09T00:00', '2026-12-10T00:00', { title: ' ', isAllDay: true }),
      event('e3', '2026-12-10T14:00', '2026-12-10T15:00', { title: 'あ'.repeat(300) }),
    ];
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
    expect(t.google.calls).toEqual([
      'list ACCESS 2026-12-08T15:00:00.000Z 2026-12-10T15:00:00.000Z',
    ]);
    expect(await t.rows('2026-12-09')).toEqual([
      {
        id: 'e2',
        title: '（件名なし）',
        allDay: true,
        start: '2026-12-08T15:00:00.000Z',
        end: '2026-12-09T15:00:00.000Z',
        location: null,
      },
      {
        id: 'e1',
        title: '定例',
        allDay: false,
        start: '2026-12-09T01:00:00.000Z',
        end: '2026-12-09T02:00:00.000Z',
        location: '渋谷駅',
      },
    ]);
    const tomorrow = await t.rows('2026-12-10');
    expect(tomorrow.map((e) => e.id)).toEqual(['e3']);
    expect(tomorrow[0]!.title).toHaveLength(255);
    expect(await t.integration()).toMatchObject({
      status: 'connected',
      lastSyncedAt: NOW,
      lastError: null,
    });
  });

  it('連携先から消えた予定は消え、変わった予定は書き換わる（保存済みの内容に頼らない）', async () => {
    const t = await setup();
    t.google.state.events = [
      event('e1', '2026-12-09T10:00', '2026-12-09T11:00'),
      event('e2', '2026-12-09T13:00', '2026-12-09T14:00'),
    ];
    await syncCalendars(t.deps, U1, DATES);
    t.google.state.events = [event('e2', '2026-12-09T15:00', '2026-12-09T16:00')];
    await syncCalendars(t.deps, U1, DATES);
    expect(await t.rows('2026-12-09')).toMatchObject([
      { id: 'e2', start: '2026-12-09T06:00:00.000Z' },
    ]);
  });

  it('日をまたぐ予定は、日ごとの2行になる。範囲の外にしか掛からない予定は入れない', async () => {
    const t = await setup();
    t.google.state.events = [
      event('night', '2026-12-09T23:00', '2026-12-10T01:00'),
      // 前日の終日の予定（今日 0:00 で終わる）
      event('yesterday', '2026-12-08T00:00', '2026-12-09T00:00', { isAllDay: true }),
      // 長さの無い予定は、開始の日に入る
      event('point', '2026-12-10T00:00', '2026-12-10T00:00'),
    ];
    await syncCalendars(t.deps, U1, DATES);
    expect(await t.rows('2026-12-09')).toMatchObject([
      { id: 'night', start: '2026-12-09T14:00:00.000Z', end: '2026-12-09T15:00:00.000Z' },
    ]);
    expect(await t.rows('2026-12-10')).toMatchObject([
      { id: 'night', start: '2026-12-09T15:00:00.000Z', end: '2026-12-09T16:00:00.000Z' },
      { id: 'point' },
    ]);
  });

  it('期限が近いアクセストークンは、更新してから取る。保存済みのトークン（暗号文）が書き換わる（IT-139）', async () => {
    const t = await setup();
    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: new Date(NOW.getTime() + 30_000).toISOString(),
    });
    const before = (await t.integration())!;
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
    // トークンの書き戻しでは、世代は変わらない（連携のやり直しではない）
    const after = (await t.integration())!;
    expect(after.generation).toBe(before.generation);
    expect(after.tokenCiphertext).not.toBe(before.tokenCiphertext);
    expect(t.google.calls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual([
      'refresh REFRESH',
      'list ACCESS-NEW',
    ]);
    expect(await t.tokens('google')).toEqual({
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-NEW',
      expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
    });
  });

  it('更新で新しいリフレッシュトークンが返ったら、それに替える（Microsoft）', async () => {
    const t = await setup(['outlook']);
    await t.setTokens('outlook', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: new Date(NOW.getTime() - 1000).toISOString(),
    });
    t.outlook.state.refreshed = {
      accessToken: 'ACCESS-NEW',
      refreshToken: 'REFRESH-2',
      expiresInSeconds: 3600,
    };
    await syncCalendars(t.deps, U1, DATES);
    expect((await t.tokens('outlook'))!.refreshToken).toBe('REFRESH-2');
  });

  it('トークンが拒否されたら status=error にし、予定なしで例外にする。次からは連携先を呼ばない（IT-140）', async () => {
    const t = await setup();
    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    t.google.state.refreshError = new TokenRejectedError();
    const calendar = syncedCalendar(t.deps);
    await expect(calendar.list(U1, DATES)).rejects.toThrow('calendar sync failed');
    expect(await t.integration()).toMatchObject({ status: 'error', lastError: 'token_rejected' });
    expect(t.failures).toEqual([{ provider: 'google', reason: 'token_rejected' }]);

    await expect(calendar.list(U1, DATES)).rejects.toThrow();
    expect(t.google.calls).toEqual(['refresh REFRESH']);
    expect(t.failures.at(-1)).toEqual({ provider: 'google', reason: 'needs_reconnect' });
  });

  it('予定の取得が拒否されたとき・保存済みのトークンが読めないときも status=error', async () => {
    const t = await setup(['google', 'outlook']);
    t.google.state.listError = new TokenRejectedError();
    await t.repos.calendarIntegrations.update(U1, 'outlook', { tokenCiphertext: 'v1.a.b.c.d' });
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 2, failed: 2 });
    expect(await t.integration('google')).toMatchObject({
      status: 'error',
      lastError: 'token_rejected',
    });
    expect(await t.integration('outlook')).toMatchObject({
      status: 'error',
      lastError: 'token_unreadable',
    });
    expect(t.outlook.calls).toEqual([]);
  });

  it('連携が切れたら、その連携の取り込み済みの予定をすべて消す。もう片方の予定は残す', async () => {
    const t = await setup(['google', 'outlook']);
    t.google.state.events = [event('g1', '2026-12-09T10:00', '2026-12-09T11:00')];
    t.outlook.state.events = [event('m1', '2026-12-09T13:00', '2026-12-09T14:00')];
    await syncCalendars(t.deps, U1, DATES);
    // 今日・明日以外の日の行（過ぎた日の残り）も消す
    const google = (await t.integration('google'))!;
    await t.repos.calendarEvents.upsertMany([
      {
        userId: U1,
        calendarIntegrationId: google.id,
        externalEventId: 'old',
        eventTitle: 'old',
        eventDate: '2026-12-01',
        startTime: jst('2026-12-01T10:00'),
        endTime: jst('2026-12-01T11:00'),
      },
    ]);
    const googleRows = () =>
      conn.db.$count(calendarEvent, eq(calendarEvent.calendarIntegrationId, google.id));
    expect(await googleRows()).toBe(2);

    t.google.state.listError = new TokenRejectedError();
    const entries = await syncedCalendar(t.deps).list(U1, DATES);
    expect(entries.map((e) => e.title)).toEqual(['m1']);
    expect(await googleRows()).toBe(0);
    expect((await t.rows('2026-12-09')).map((e) => e.id)).toEqual(['m1']);
    expect(await t.integration('google')).toMatchObject({ status: 'error' });
  });

  it('更新を待つ間に解除・退会されたら、行を作り直さない', async () => {
    const t = await setup();
    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    t.google.client.refresh = async () => {
      // 連携先の応答を待つ間に、解除が行を消す
      await t.repos.calendarIntegrations.delete(U1, 'google');
      return { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 };
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.integration()).toBeUndefined();
    expect(t.failures).toEqual([{ provider: 'google', reason: 'superseded' }]);
    // 予定を取りにいかない
    expect(t.google.calls).toEqual([]);
  });

  const NEW_TOKENS = {
    refreshToken: 'REFRESH-OTHER-ACCOUNT',
    accessToken: 'ACCESS-OTHER-ACCOUNT',
    expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
  };

  it.each([
    ['解除してから', true],
    ['解除を挟まずに', false],
  ])(
    '更新を待つ間に%s別のアカウントで再連携されても、新しい連携のトークンを上書きしない',
    async (_name, unlinkFirst) => {
      const t = await setup();
      await t.setTokens('google', {
        refreshToken: 'REFRESH',
        accessToken: 'ACCESS-OLD',
        expiresAt: NOW.toISOString(),
      });
      t.google.client.refresh = async () => {
        await t.relink('google', NEW_TOKENS, unlinkFirst);
        return { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 };
      };
      // 書き戻しは0行になり、この結果は捨てられる
      expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
      expect(await t.tokens('google')).toEqual(NEW_TOKENS);
      expect(t.failures).toEqual([{ provider: 'google', reason: 'superseded' }]);
      expect(await t.integration()).toMatchObject({ status: 'connected', lastSyncedAt: null });
      expect(t.google.calls).toEqual([]);
    },
  );

  it('予定の取得・拒否の応答を待つ間に再連携されても、新しい連携の予定・状態に触れない', async () => {
    const t = await setup();
    // 1) 予定の取得を待つ間に再連携：前のアカウントの予定を、新しい連携に書かない
    t.google.client.listEvents = async () => {
      await t.relink('google', NEW_TOKENS);
      return [event('old-account', '2026-12-09T10:00', '2026-12-09T11:00')];
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.rows(DATES[0]!)).toEqual([]);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastSyncedAt: null });
    expect(t.failures.at(-1)).toEqual({ provider: 'google', reason: 'superseded' });

    // 2) 拒否の応答が遅れて届いても、新しい連携を「切れた」にしない
    t.google.client.listEvents = async () => {
      await t.relink('google', NEW_TOKENS);
      throw new TokenRejectedError();
    };
    await syncCalendars(t.deps, U1, DATES);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
    expect(await t.tokens('google')).toEqual(NEW_TOKENS);
  });

  it('更新（refresh）が拒否される間に再連携されても、新しい連携を「切れた」にしない', async () => {
    const t = await setup();
    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    t.google.client.refresh = async () => {
      await t.relink('google', NEW_TOKENS);
      throw new TokenRejectedError();
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(t.failures).toEqual([{ provider: 'google', reason: 'superseded' }]);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
    expect(await t.rows(DATES[0]!)).toEqual([]);
    expect(await t.tokens('google')).toEqual(NEW_TOKENS);
  });

  it('同じミリ秒に連携し直されても（連携日時・行の ID が同じでも）、世代で見分けて結果を捨てる', async () => {
    const t = await setup();
    const connectedAt = new Date(NOW);
    const linkAt = async (value: StoredTokens) =>
      t.repos.calendarIntegrations.upsert({
        userId: U1,
        provider: 'google',
        tokenCiphertext: await t.encrypted('google', value),
        connectedAt,
      });
    const first = await linkAt({
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS',
      expiresAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    });
    let second: typeof first | undefined;
    // 予定の取得を待つ間に、同じ連携日時で連携し直す（解除を挟まないので、行の ID も同じ）
    t.google.client.listEvents = async () => {
      second = await linkAt(NEW_TOKENS);
      return [event('old-account', '2026-12-09T10:00', '2026-12-09T11:00')];
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(second).toMatchObject({ id: first.id, connectedAt: first.connectedAt });
    expect(second!.generation).not.toBe(first.generation);
    expect(t.failures).toEqual([{ provider: 'google', reason: 'superseded' }]);
    expect(await t.rows(DATES[0]!)).toEqual([]);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastSyncedAt: null });

    // 拒否の応答が遅れて届いた場合も、新しい連携を「切れた」にしない
    t.google.client.listEvents = async () => {
      await linkAt(NEW_TOKENS);
      throw new TokenRejectedError();
    };
    await syncCalendars(t.deps, U1, DATES);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
  });

  it('世代の確認は行をロックして行う：確定するまで、別の接続からの再連携（上書き）を待たせる', async () => {
    const t = await setup();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // 1本目の接続：トランザクションの中で、行をロックして読む（取り込みの書き込みと同じ読み方）
    const first = conn.db.transaction(async (tx) => {
      const row = await repositories(tx).calendarIntegrations.findByProvider(U1, 'google', true);
      expect(row).toBeDefined();
      locked();
      await held;
    });
    await lockTaken;
    // 2本目の接続：再連携（行の上書き）は、1本目が確定するまで終わらない
    let done = false;
    const second = t.relink('google', NEW_TOKENS).then(() => (done = true));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(done).toBe(false);
    // ロックなしの読み取りは待たない
    expect(await t.integration()).toMatchObject({ status: 'connected' });
    release();
    await first;
    await second;
    expect(done).toBe(true);
    expect(await t.tokens('google')).toEqual(NEW_TOKENS);
  });

  it('同じ連携の別の取り込みが先にトークンを書き戻していても、手元のトークンで取り込みを続ける', async () => {
    const t = await setup();
    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    const OTHER = { ...NEW_TOKENS, refreshToken: 'REFRESH', accessToken: 'ACCESS-BY-OTHER-SYNC' };
    t.google.client.refresh = async () => {
      // 並行する取り込みが、先に更新して書き戻した（連携し直しではない）
      await t.setTokens('google', OTHER);
      return { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 };
    };
    t.google.state.events = [event('e1', '2026-12-09T10:00', '2026-12-09T11:00')];
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
    // 先に書かれた値は上書きしない
    expect(await t.tokens('google')).toEqual(OTHER);
    expect((await t.rows(DATES[0]!)).map((r) => r.id)).toEqual(['e1']);
  });

  it('別の利用者・別の連携先の行から写した暗号文は読めず、status=error になる（連携先を呼ばない）', async () => {
    const t = await setup(['google', 'outlook']);
    await t.repos.users.ensure(U2);
    const foreign = await t.encrypted('google', NEW_TOKENS, U2);
    const outlookRow = (await t.integration('outlook'))!;
    await t.repos.calendarIntegrations.update(U1, 'google', { tokenCiphertext: foreign });
    await t.repos.calendarIntegrations.update(U1, 'outlook', {
      tokenCiphertext: (await t.encrypted('google', NEW_TOKENS))!,
    });
    expect(outlookRow.status).toBe('connected');
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 2, failed: 2 });
    for (const provider of ['google', 'outlook'] as const) {
      expect(await t.integration(provider)).toMatchObject({
        status: 'error',
        lastError: 'token_unreadable',
      });
    }
    expect(t.google.calls).toEqual([]);
    expect(t.outlook.calls).toEqual([]);
  });

  it('KMS の一時的な失敗では状態を変えない（復号・書き戻しのどちらでも）。文に鍵・トークンを出さない', async () => {
    const t = await setup();
    const failing = new ExternalApiError(
      'kms',
      'decrypt',
      'network',
      undefined,
      undefined,
      'TimeoutError',
    );
    const real = t.deps.cipher;
    t.deps.cipher = { ...real, decrypt: async () => Promise.reject(failing) };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(t.failures.at(-1)).toEqual({
      provider: 'google',
      reason: 'kms.decrypt failed: network',
    });

    await t.setTokens('google', {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    t.deps.cipher = {
      ...real,
      encrypt: async () =>
        Promise.reject(new ExternalApiError('kms', 'generateDataKey', 'http', 500)),
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(t.failures.at(-1)!.reason).toBe('kms.generateDataKey failed: http 500');
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
    expect((await t.tokens('google'))!.accessToken).toBe('ACCESS-OLD');
  });

  it('255 文字を超える予定の ID は、SHA-256 のダイジェストに置き換える（切り詰めて衝突させない）', async () => {
    const t = await setup();
    const long = (tail: string) => `${'x'.repeat(300)}${tail}`;
    t.google.state.events = [
      event(long('a'), '2026-12-09T10:00', '2026-12-09T11:00'),
      event(long('b'), '2026-12-09T12:00', '2026-12-09T13:00'),
      event('y'.repeat(255), '2026-12-09T14:00', '2026-12-09T15:00'),
    ];
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
    const ids = (await t.rows(DATES[0]!)).map((r) => r.id);
    // 先頭 255 文字が同じ2件が、別の行になる。上限ちょうどの ID はそのまま
    expect(ids).toEqual([
      `sha256:${createHash('sha256').update(long('a')).digest('hex')}`,
      `sha256:${createHash('sha256').update(long('b')).digest('hex')}`,
      'y'.repeat(255),
    ]);
    // 取り直しても、同じキーになる（行が増えない）
    await syncCalendars(t.deps, U1, DATES);
    expect((await t.rows(DATES[0]!)).map((r) => r.id)).toEqual(ids);
  });

  it('片方だけ失敗なら、もう片方の予定を返す', async () => {
    const t = await setup(['google', 'outlook']);
    t.google.state.listError = new ExternalApiError('google-calendar', 'listEvents', 'timeout');
    t.outlook.state.events = [event('m1', '2026-12-09T10:00', '2026-12-09T11:00')];
    const entries = await syncedCalendar(t.deps).list(U1, DATES);
    expect(entries.map((e) => [e.date, e.title])).toEqual([['2026-12-09', 'm1']]);
    expect(t.failures).toEqual([
      { provider: 'google', reason: 'google-calendar.listEvents failed: timeout' },
    ]);
  });

  it('一時的な失敗（タイムアウト・5xx）では状態を変えず、保存済みの予定も消さない', async () => {
    const t = await setup();
    t.google.state.events = [event('e1', '2026-12-09T10:00', '2026-12-09T11:00')];
    await syncCalendars(t.deps, U1, DATES);
    t.google.state.listError = new ExternalApiError('google-calendar', 'listEvents', 'http', 503);
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
    expect(await t.rows('2026-12-09')).toHaveLength(1);
    // 次に成功すれば、そのまま取れる
    t.google.state.listError = undefined;
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
  });

  it('連携先が未設定（OAuth クライアントが未登録）なら、失敗として数えるだけで状態は変えない', async () => {
    const t = await setup();
    t.deps.provider = async () => undefined;
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.integration()).toMatchObject({ status: 'connected' });
    expect(t.failures).toEqual([{ provider: 'google', reason: 'not_configured' }]);
  });

  it('連携が無い利用者は、何も呼ばずに空を返す', async () => {
    const t = await setup([]);
    expect(await syncedCalendar(t.deps).list(U1, DATES)).toEqual([]);
    expect(t.failures).toEqual([]);
  });

  it('失敗の知らせに、トークンを含めない', async () => {
    const t = await setup();
    t.google.state.listError = new Error('boom ACCESS REFRESH');
    await syncCalendars(t.deps, U1, DATES);
    expect(t.failures).toEqual([{ provider: 'google', reason: 'failed' }]);
  });
});
