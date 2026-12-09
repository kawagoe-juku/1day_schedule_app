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
import { memoryIntegrationSecrets } from '../../src/adapters/integration-secrets.js';
import { syncCalendars, syncedCalendar, type CalendarDeps } from '../../src/calendar-sync.js';
import { createDb, type DbConnection } from '../../src/db/client.js';
import type { CalendarProvider } from '../../src/db/repositories/calendar-integration-repository.js';
import { repositories } from '../../src/db/repositories/index.js';
import { calendarEvent, user } from '../../src/db/schema.js';
import { testDatabaseUrl } from '../helpers/test-db.js';

const U1 = 'calsync-test-user-1';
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
  const secrets = memoryIntegrationSecrets();
  const fakes = { google: fakeProvider(), outlook: fakeProvider() };
  const failures: { provider: string; reason: string }[] = [];
  /** 連携ごとの保存先の名前 */
  const names = {
    google: secrets.newName(U1, 'google'),
    outlook: secrets.newName(U1, 'outlook'),
  };
  for (const provider of providers) {
    await repos.calendarIntegrations.upsert({
      userId: U1,
      provider,
      secretName: names[provider],
    });
    await secrets.create(names[provider], {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS',
      expiresAt: new Date(NOW.getTime() + 30 * 60_000).toISOString(),
    });
  }
  const deps: CalendarDeps = {
    db: conn.db,
    secrets,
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
  return { repos, secrets, names, deps, failures, rows, integration, ...fakes };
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

  it('期限が近いアクセストークンは、更新してから取る。シークレットが書き換わる（IT-139）', async () => {
    const t = await setup();
    await t.secrets.update(t.names.google, {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: new Date(NOW.getTime() + 30_000).toISOString(),
    });
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 0 });
    expect(t.google.calls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual([
      'refresh REFRESH',
      'list ACCESS-NEW',
    ]);
    expect(await t.secrets.get(t.names.google)).toEqual({
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-NEW',
      expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
    });
  });

  it('更新で新しいリフレッシュトークンが返ったら、それに替える（Microsoft）', async () => {
    const t = await setup(['outlook']);
    await t.secrets.update(t.names.outlook, {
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
    expect((await t.secrets.get(t.names.outlook))!.refreshToken).toBe('REFRESH-2');
  });

  it('トークンが拒否されたら status=error にし、予定なしで例外にする。次からは連携先を呼ばない（IT-140）', async () => {
    const t = await setup();
    await t.secrets.update(t.names.google, {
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

  it('予定の取得が拒否されたとき・シークレットが無いときも status=error', async () => {
    const t = await setup(['google', 'outlook']);
    t.google.state.listError = new TokenRejectedError();
    await t.secrets.delete(t.names.outlook);
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 2, failed: 2 });
    expect(await t.integration('google')).toMatchObject({
      status: 'error',
      lastError: 'token_rejected',
    });
    expect(await t.integration('outlook')).toMatchObject({
      status: 'error',
      lastError: 'secret_missing',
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

  it('更新を待つ間に解除・退会されたら、シークレットを作り直さない', async () => {
    const t = await setup();
    await t.secrets.update(t.names.google, {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    t.google.client.refresh = async () => {
      // 連携先の応答を待つ間に、解除がシークレットを消す
      await t.secrets.delete(t.names.google);
      return { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 };
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.secrets.get(t.names.google)).toBeUndefined();
    expect(t.secrets.store.size).toBe(0);
    // 一時的な失敗として扱い、状態は変えない
    expect(await t.integration()).toMatchObject({ status: 'connected' });
    expect(t.google.calls).toEqual([]);
  });

  it('更新を待つ間に解除→別のアカウントで再連携されても、新しい連携のトークン・予定・状態に触れない', async () => {
    const t = await setup();
    await t.secrets.update(t.names.google, {
      refreshToken: 'REFRESH',
      accessToken: 'ACCESS-OLD',
      expiresAt: NOW.toISOString(),
    });
    const renewed = t.secrets.newName(U1, 'google');
    const NEW_TOKENS = {
      refreshToken: 'REFRESH-OTHER-ACCOUNT',
      accessToken: 'ACCESS-OTHER-ACCOUNT',
      expiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
    };
    const relink = async () => {
      await t.secrets.delete(t.names.google);
      await t.repos.calendarIntegrations.delete(U1, 'google');
      await t.secrets.create(renewed, NEW_TOKENS);
      await t.repos.calendarIntegrations.upsert({
        userId: U1,
        provider: 'google',
        secretName: renewed,
      });
    };
    // 1) 更新の応答を待つ間に再連携：古い名前への書き戻しは失敗し、捨てられる
    t.google.client.refresh = async () => {
      await relink();
      return { accessToken: 'ACCESS-NEW', expiresInSeconds: 3600 };
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.secrets.get(renewed)).toEqual(NEW_TOKENS);
    expect([...t.secrets.store.keys()]).toEqual([renewed]);

    // 2) 予定の取得を待つ間に再連携：前のアカウントの予定を、新しい連携に書かない
    const again = t.secrets.newName(U1, 'google');
    t.google.client.listEvents = async () => {
      await t.secrets.delete(renewed);
      await t.repos.calendarIntegrations.delete(U1, 'google');
      await t.secrets.create(again, NEW_TOKENS);
      await t.repos.calendarIntegrations.upsert({
        userId: U1,
        provider: 'google',
        secretName: again,
      });
      return [event('old-account', '2026-12-09T10:00', '2026-12-09T11:00')];
    };
    expect(await syncCalendars(t.deps, U1, DATES)).toEqual({ total: 1, failed: 1 });
    expect(await t.rows(DATES[0]!)).toEqual([]);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastSyncedAt: null });
    expect(t.failures.at(-1)).toEqual({ provider: 'google', reason: 'superseded' });

    // 3) 拒否の応答が遅れて届いても、新しい連携を「切れた」にしない
    t.google.client.listEvents = async () => {
      await t.repos.calendarIntegrations.update(U1, 'google', { secretName: renewed });
      throw new TokenRejectedError();
    };
    await syncCalendars(t.deps, U1, DATES);
    expect(await t.integration()).toMatchObject({ status: 'connected', lastError: null });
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
