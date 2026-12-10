import { describe, expect, it } from 'vitest';
import {
  TokenRejectedError,
  createGoogleCalendar,
  createOutlookCalendar,
} from '../../src/adapters/calendar-provider.js';
import { ExternalApiError } from '../../src/adapters/http.js';
import { mockCalendarProvider } from '../../src/adapters/mock.js';
import { createFakeFetch, hang, json, status, type Responder } from '../helpers/fake-fetch.js';

const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_EVENTS = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const GOOGLE_REVOKE = 'https://oauth2.googleapis.com/revoke';
const MS_TOKEN = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const MS_EVENTS = 'https://graph.microsoft.com/v1.0/me/calendarView';
const REDIRECT = 'https://app.example.com/api/integrations/google/callback';
const client = { clientId: 'client-id', clientSecret: 'CLIENT-SECRET' };
const FROM = new Date('2026-12-09T00:00:00+09:00');
const TO = new Date('2026-12-11T00:00:00+09:00');

function setup() {
  const api = createFakeFetch();
  const http = { fetch: api.fetch, retries: 0 };
  return {
    api,
    google: createGoogleCalendar(client, http),
    outlook: createOutlookCalendar(client, http),
    form: (index = 0) => new URLSearchParams(api.calls[index]!.body as string),
  };
}
const tokenResponse = (extra: object = {}) =>
  json({ access_token: 'ACCESS', expires_in: 3599, token_type: 'Bearer', ...extra });

describe('認可 URL', () => {
  const params = { state: 'STATE', codeChallenge: 'CHALLENGE', redirectUri: REDIRECT };

  it('Google：読み取りだけのスコープ・PKCE（S256）・リフレッシュトークンを必ずもらう指定', () => {
    const url = new URL(setup().google.authorizationUrl(params));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'client-id',
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'https://www.googleapis.com/auth/calendar.events.readonly',
      state: 'STATE',
      code_challenge: 'CHALLENGE',
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
    });
  });

  it('Microsoft：Calendars.Read と offline_access・PKCE（S256）', () => {
    const url = new URL(setup().outlook.authorizationUrl(params));
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'client-id',
      response_type: 'code',
      redirect_uri: REDIRECT,
      scope: 'Calendars.Read offline_access',
      state: 'STATE',
      code_challenge: 'CHALLENGE',
      code_challenge_method: 'S256',
      response_mode: 'query',
    });
  });

  it('署名の鍵は、クライアントシークレットから導いた別の値（同じシークレットなら毎回同じ）', () => {
    const { google, outlook } = setup();
    expect(google.signingKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(google.signingKey).not.toContain('CLIENT-SECRET');
    expect(setup().google.signingKey).toBe(google.signingKey);
    expect(outlook.signingKey).toBe(google.signingKey);
    const other = createGoogleCalendar({ clientId: 'client-id', clientSecret: 'OTHER-SECRET' });
    expect(other.signingKey).not.toBe(google.signingKey);
  });

  it('クライアントシークレットは URL に入らない', () => {
    const { google, outlook } = setup();
    expect(google.authorizationUrl(params)).not.toContain('CLIENT-SECRET');
    expect(outlook.authorizationUrl(params)).not.toContain('CLIENT-SECRET');
  });
});

describe('トークンの交換・更新', () => {
  it('交換：フォーム形式で、コード・verifier・リダイレクト URI・クライアントの値を送る', async () => {
    const { api, google, form } = setup();
    api.on('POST', GOOGLE_TOKEN, () => tokenResponse({ refresh_token: 'REFRESH' }));
    expect(
      await google.exchangeCode({ code: 'CODE', codeVerifier: 'VERIFIER', redirectUri: REDIRECT }),
    ).toEqual({ accessToken: 'ACCESS', refreshToken: 'REFRESH', expiresInSeconds: 3599 });
    const call = api.calls[0]!;
    expect(call.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    // 値はすべて本文で送る（URL のクエリには何も付けない）
    expect(call.url.search).toBe('');
    expect(Object.fromEntries(form())).toEqual({
      client_id: 'client-id',
      client_secret: 'CLIENT-SECRET',
      grant_type: 'authorization_code',
      code: 'CODE',
      code_verifier: 'VERIFIER',
      redirect_uri: REDIRECT,
    });
  });

  it('更新：リフレッシュトークンを送る。新しいリフレッシュトークンは、返ったときだけ持つ', async () => {
    const { api, google, outlook, form } = setup();
    api.on('POST', GOOGLE_TOKEN, () => tokenResponse());
    api.on('POST', MS_TOKEN, () => tokenResponse({ refresh_token: 'ROTATED' }));
    expect(await google.refresh('REFRESH')).toEqual({
      accessToken: 'ACCESS',
      refreshToken: undefined,
      expiresInSeconds: 3599,
    });
    expect(Object.fromEntries(form(0))).toEqual({
      client_id: 'client-id',
      client_secret: 'CLIENT-SECRET',
      grant_type: 'refresh_token',
      refresh_token: 'REFRESH',
    });
    expect((await outlook.refresh('REFRESH')).refreshToken).toBe('ROTATED');
    expect(form(1).get('scope')).toBe('Calendars.Read offline_access');
  });

  it('invalid_grant（取り消し・期限切れ）は TokenRejectedError', async () => {
    const { api, google, outlook } = setup();
    api.on('POST', GOOGLE_TOKEN, () => json({ error: 'invalid_grant' }, 400));
    api.on('POST', MS_TOKEN, () =>
      json({ error: 'invalid_grant', error_description: 'AADSTS70000: …' }, 400),
    );
    await expect(google.refresh('REFRESH')).rejects.toBeInstanceOf(TokenRejectedError);
    await expect(outlook.refresh('REFRESH')).rejects.toBeInstanceOf(TokenRejectedError);
  });

  it('ほかの失敗（クライアントの設定違い・5xx）は ExternalApiError で、文にトークンや本文を含まない', async () => {
    const { api, google } = setup();
    api.on(
      'POST',
      GOOGLE_TOKEN,
      () => json({ error: 'invalid_client', error_description: 'secret CLIENT-SECRET' }, 401),
      () => status(503),
    );
    for (const expected of [401, 503]) {
      const error = await google.refresh('REFRESH-TOKEN').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ExternalApiError);
      expect((error as ExternalApiError).status).toBe(expected);
      expect(JSON.stringify(error) + (error as Error).message).not.toMatch(
        /REFRESH-TOKEN|CLIENT-SECRET/,
      );
    }
  });

  it('アクセストークンの無い応答は、形の違いとして失敗する', async () => {
    const { api, google } = setup();
    api.on('POST', GOOGLE_TOKEN, () => json({ expires_in: 10 }));
    await expect(google.refresh('REFRESH')).rejects.toMatchObject({ kind: 'invalid_response' });
  });
});

describe('予定の取得', () => {
  it('Google：期間と「繰り返しを1回ごとに」を指定し、時刻あり・終日を変換する。取り消しは除く', async () => {
    const { api, google } = setup();
    api.on('GET', GOOGLE_EVENTS, () =>
      json({
        items: [
          {
            id: 'e1',
            status: 'confirmed',
            summary: '定例',
            location: '渋谷駅',
            start: { dateTime: '2026-12-09T10:00:00+09:00' },
            end: { dateTime: '2026-12-09T11:00:00+09:00' },
          },
          { id: 'e2', start: { date: '2026-12-09' }, end: { date: '2026-12-10' } },
          {
            id: 'e3',
            status: 'cancelled',
            start: { dateTime: '2026-12-09T12:00:00Z' },
            end: { dateTime: '2026-12-09T13:00:00Z' },
          },
        ],
      }),
    );
    expect(await google.listEvents('ACCESS', FROM, TO)).toEqual([
      {
        id: 'e1',
        title: '定例',
        isAllDay: false,
        start: new Date('2026-12-09T01:00:00Z'),
        end: new Date('2026-12-09T02:00:00Z'),
        location: '渋谷駅',
      },
      {
        id: 'e2',
        title: '',
        isAllDay: true,
        start: new Date('2026-12-08T15:00:00Z'),
        end: new Date('2026-12-09T15:00:00Z'),
        location: undefined,
      },
    ]);
    const call = api.calls[0]!;
    expect(call.headers.get('authorization')).toBe('Bearer ACCESS');
    expect(Object.fromEntries(call.url.searchParams)).toMatchObject({
      timeMin: '2026-12-08T15:00:00.000Z',
      timeMax: '2026-12-10T15:00:00.000Z',
      singleEvents: 'true',
      maxResults: '100',
    });
    // トークンは URL に付けない
    expect(call.url.toString()).not.toContain('ACCESS');
  });

  it('Google：予定が無い（items なし）ときは空', async () => {
    const { api, google } = setup();
    api.on('GET', GOOGLE_EVENTS, () => json({}));
    expect(await google.listEvents('ACCESS', FROM, TO)).toEqual([]);
  });

  it('Microsoft：UTC の時刻・終日・取り消しを変換する', async () => {
    const { api, outlook } = setup();
    api.on('GET', MS_EVENTS, () =>
      json({
        value: [
          {
            id: 'm1',
            subject: '打ち合わせ',
            isAllDay: false,
            isCancelled: false,
            location: { displayName: '会議室A' },
            start: { dateTime: '2026-12-09T01:00:00.0000000', timeZone: 'UTC' },
            end: { dateTime: '2026-12-09T02:30:00.0000000', timeZone: 'UTC' },
          },
          {
            id: 'm2',
            subject: null,
            isAllDay: true,
            location: { displayName: '' },
            start: { dateTime: '2026-12-10T00:00:00.0000000', timeZone: 'UTC' },
            end: { dateTime: '2026-12-11T00:00:00.0000000', timeZone: 'UTC' },
          },
          {
            id: 'm3',
            subject: '中止',
            isCancelled: true,
            start: { dateTime: '2026-12-09T03:00:00.0000000', timeZone: 'UTC' },
            end: { dateTime: '2026-12-09T04:00:00.0000000', timeZone: 'UTC' },
          },
        ],
      }),
    );
    expect(await outlook.listEvents('ACCESS', FROM, TO)).toEqual([
      {
        id: 'm1',
        title: '打ち合わせ',
        isAllDay: false,
        start: new Date('2026-12-09T01:00:00Z'),
        end: new Date('2026-12-09T02:30:00Z'),
        location: '会議室A',
      },
      {
        id: 'm2',
        title: '',
        isAllDay: true,
        start: new Date('2026-12-10T00:00:00+09:00'),
        end: new Date('2026-12-11T00:00:00+09:00'),
        location: undefined,
      },
    ]);
    expect(Object.fromEntries(api.calls[0]!.url.searchParams)).toMatchObject({
      startDateTime: '2026-12-08T15:00:00.000Z',
      endDateTime: '2026-12-10T15:00:00.000Z',
      $top: '100',
    });
  });

  it('Microsoft：終日が UTC に直されて返っても（日本の 12/10 終日＝12/9 15:00Z から）、日本時間の日付にする', async () => {
    const { api, outlook } = setup();
    api.on('GET', MS_EVENTS, () =>
      json({
        value: [
          {
            id: 'm4',
            subject: '休暇',
            isAllDay: true,
            start: { dateTime: '2026-12-09T15:00:00.0000000', timeZone: 'UTC' },
            end: { dateTime: '2026-12-10T15:00:00.0000000', timeZone: 'UTC' },
          },
        ],
      }),
    );
    expect(await outlook.listEvents('ACCESS', FROM, TO)).toMatchObject([
      {
        id: 'm4',
        isAllDay: true,
        start: new Date('2026-12-10T00:00:00+09:00'),
        end: new Date('2026-12-11T00:00:00+09:00'),
      },
    ]);
    // 時刻を変える指定（Prefer）には頼らない
    expect(api.calls[0]!.headers.get('prefer')).toBeNull();
  });

  const googleItem = (id: string) => ({
    id,
    start: { dateTime: '2026-12-09T10:00:00+09:00' },
    end: { dateTime: '2026-12-09T11:00:00+09:00' },
  });
  const graphItem = (id: string) => ({
    id,
    start: { dateTime: '2026-12-09T01:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-12-09T02:00:00.0000000', timeZone: 'UTC' },
  });

  it('Google：nextPageToken をたどって全ページを取る', async () => {
    const { api, google } = setup();
    api.on(
      'GET',
      GOOGLE_EVENTS,
      () => json({ items: [googleItem('p1')], nextPageToken: 'PAGE-2' }),
      () => json({ items: [googleItem('p2')], nextPageToken: 'PAGE-3' }),
      () => json({ items: [googleItem('p3')] }),
    );
    expect((await google.listEvents('ACCESS', FROM, TO)).map((e) => e.id)).toEqual([
      'p1',
      'p2',
      'p3',
    ]);
    expect(api.calls.map((c) => c.url.searchParams.get('pageToken'))).toEqual([
      null,
      'PAGE-2',
      'PAGE-3',
    ]);
    // 2ページ目以降も、同じ条件・同じ絞り込み
    expect(api.calls[2]!.url.searchParams.get('timeMin')).toBe('2026-12-08T15:00:00.000Z');
    expect(api.calls[0]!.url.searchParams.get('fields')).toContain('nextPageToken');
  });

  it('Microsoft：@odata.nextLink をたどって全ページを取る', async () => {
    const { api, outlook } = setup();
    api.on(
      'GET',
      MS_EVENTS,
      () => json({ value: [graphItem('p1')], '@odata.nextLink': `${MS_EVENTS}?%24skip=100` }),
      () => json({ value: [graphItem('p2')] }),
    );
    expect((await outlook.listEvents('ACCESS', FROM, TO)).map((e) => e.id)).toEqual(['p1', 'p2']);
    expect(api.calls[1]!.url.toString()).toBe(`${MS_EVENTS}?%24skip=100`);
    expect(api.calls[1]!.headers.get('authorization')).toBe('Bearer ACCESS');
  });

  it('Microsoft：次のページが Graph 以外のホストを指していたら、呼ばずに失敗する（トークンを送らない）', async () => {
    for (const next of [
      'https://evil.example.com/v1.0/me/calendarView?$skip=100',
      'https://graph.microsoft.com.evil.example.com/v1.0/me/calendarView',
      'http://graph.microsoft.com/v1.0/me/calendarView',
      'not a url',
    ]) {
      const { api, outlook } = setup();
      api.on('GET', MS_EVENTS, () => json({ value: [graphItem('p1')], '@odata.nextLink': next }));
      const error = await outlook.listEvents('ACCESS', FROM, TO).catch((e: unknown) => e);
      expect(error, next).toBeInstanceOf(ExternalApiError);
      expect((error as ExternalApiError).kind).toBe('invalid_response');
      expect(api.calls).toHaveLength(1);
    }
  });

  it('途中のページで失敗したら全体が失敗（取れた分だけを返さない）。10ページを超えても失敗', async () => {
    const { api, google } = setup();
    api.on(
      'GET',
      GOOGLE_EVENTS,
      () => json({ items: [googleItem('p1')], nextPageToken: 'PAGE-2' }),
      () => status(503),
    );
    await expect(google.listEvents('ACCESS', FROM, TO)).rejects.toBeInstanceOf(ExternalApiError);

    const endless = setup();
    endless.api.on('GET', GOOGLE_EVENTS, () =>
      json({ items: [googleItem('p')], nextPageToken: 'MORE' }),
    );
    const error = await endless.google.listEvents('ACCESS', FROM, TO).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExternalApiError);
    expect((error as ExternalApiError).kind).toBe('invalid_response');
    expect(endless.api.calls).toHaveLength(10);
  });

  it('401 は TokenRejectedError、5xx は ExternalApiError', async () => {
    const { api, google, outlook } = setup();
    api.on('GET', GOOGLE_EVENTS, () => status(401));
    api.on('GET', MS_EVENTS, () => status(503));
    await expect(google.listEvents('ACCESS', FROM, TO)).rejects.toBeInstanceOf(TokenRejectedError);
    await expect(outlook.listEvents('ACCESS', FROM, TO)).rejects.toBeInstanceOf(ExternalApiError);
  });
});

describe('取り消し', () => {
  it('Google だけ：トークンをフォーム形式で送る。Microsoft には無い', async () => {
    const { api, google, outlook, form } = setup();
    api.on('POST', GOOGLE_REVOKE, () => status(200));
    await google.revoke!('REFRESH');
    expect(Object.fromEntries(form())).toEqual({ token: 'REFRESH' });
    expect(api.calls[0]!.url.search).toBe('');
    expect(outlook.revoke).toBeUndefined();
  });
});

describe('取り消しの打ち切り', () => {
  it('取り消しは、予定の取得用の短い打ち切り（http.timeoutMs）では切らない。取得・更新は短い打ち切りで切る', async () => {
    const api = createFakeFetch();
    const google = createGoogleCalendar(client, { fetch: api.fetch, retries: 0, timeoutMs: 50 });
    /** 150ms 遅れて返す（その前に打ち切られたら、本物の fetch と同じように失敗する） */
    const slow =
      (response: () => Response): Responder =>
      (call) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(response()), 150);
          call.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(call.signal.reason);
          });
        });
    api.on(
      'POST',
      GOOGLE_REVOKE,
      slow(() => status(200)),
    );
    api.on(
      'GET',
      GOOGLE_EVENTS,
      slow(() => json({ items: [] })),
    );
    api.on(
      'POST',
      GOOGLE_TOKEN,
      slow(() => tokenResponse()),
    );

    await expect(google.revoke!('REFRESH')).resolves.toBeUndefined();
    await expect(google.listEvents('ACCESS', FROM, TO)).rejects.toMatchObject({ kind: 'timeout' });
    await expect(google.refresh('REFRESH')).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('打ち切り済みの合図では、取り消しの要求を送らない。途中で打ち切ると中断し、再試行しない', async () => {
    const api = createFakeFetch();
    const google = createGoogleCalendar(client, { fetch: api.fetch, retries: 2 });
    api.on('POST', GOOGLE_REVOKE, hang);
    const aborted = new AbortController();
    aborted.abort();
    await expect(google.revoke!('REFRESH', aborted.signal)).rejects.toBeInstanceOf(
      ExternalApiError,
    );
    expect(api.calls).toEqual([]);

    const controller = new AbortController();
    const pending = google.revoke!('REFRESH', controller.signal).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    expect(await pending).toBeInstanceOf(ExternalApiError);
    expect(api.calls).toHaveLength(1);
  });
});

describe('モック', () => {
  it('同意画面を出さず、自分のコールバックへ戻る。予定は今日2件（1件は終日）と明日1件', async () => {
    const mock = mockCalendarProvider('outlook');
    const url = new URL(
      mock.authorizationUrl({ state: 'a.b', codeChallenge: 'c', redirectUri: REDIRECT }),
    );
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(Object.fromEntries(url.searchParams)).toEqual({ code: 'mock-code', state: 'a.b' });
    const events = await mock.listEvents('mock-access', FROM, TO);
    expect(
      events.map((e) => [e.isAllDay, e.start >= new Date(FROM.getTime() + 86_400_000)]),
    ).toEqual([
      [false, false],
      [true, false],
      [false, true],
    ]);
    expect(events[0]!.title).toContain('Outlook');
  });
});
