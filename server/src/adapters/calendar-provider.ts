/**
 * カレンダーの連携先（Google カレンダー・Outlook）。OAuth（認可コード＋PKCE）と、予定の読み取りだけを行う。
 * 2つの違いは、URL・スコープ・応答の形だけ。トークン・認可コードは、ログにもエラーにも出さない
 * （失敗は ExternalApiError：どの呼び出しが・どの種類で失敗したかだけを持つ）。
 */
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { ExternalApiError, requestJson, type HttpOptions } from './http.js';
import type { OAuthClient } from './integration-secrets.js';

export interface ProviderTokens {
  accessToken: string;
  /** 更新のときは、返らないことがある（その場合は前のものを使い続ける） */
  refreshToken?: string;
  expiresInSeconds: number;
}

export interface ProviderEvent {
  id: string;
  title: string;
  isAllDay: boolean;
  start: Date;
  end: Date;
  location?: string;
}

export interface CalendarProviderClient {
  scope: string;
  /** state の署名と PKCE に使う鍵（クライアントシークレットから導いた値） */
  signingKey: string;
  authorizationUrl(p: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(p: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<ProviderTokens>;
  refresh(refreshToken: string): Promise<ProviderTokens>;
  /** from 以上 to 未満に重なる予定（取り消されたものを除く）。全ページを取り、途中で失敗したら全体を失敗にする */
  listEvents(accessToken: string, from: Date, to: Date): Promise<ProviderEvent[]>;
  /** 連携先での許可の取り消し（Google だけ）。signal が打ち切られたら、要求を送らない・中断する・再試行しない */
  revoke?(token: string, signal?: AbortSignal): Promise<void>;
}

/** 解除・退会のとき、連携先での許可の取り消し（復号を含む）を待つ時間の上限 */
export const REVOKE_TIMEOUT_MS = 10_000;

/** トークンが連携先に拒否された（利用者が許可を取り消した・期限が切れた）。再連携が必要 */
export class TokenRejectedError extends Error {
  constructor() {
    super('calendar token rejected');
    this.name = 'TokenRejectedError';
  }
}

const TokenResponse = z
  .object({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1).optional(),
    expires_in: z.number().positive(),
  })
  .transform((t) => ({
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresInSeconds: t.expires_in,
  }));

/** 1回の取り込みでたどるページ数の上限（1ページ 100 件）。超えたら失敗にする（一部だけで入れ替えない） */
const MAX_PAGES = 10;
const GRAPH_ORIGIN = 'https://graph.microsoft.com';

/** 1ページ分の予定と、次のページの手がかり（Google はトークン、Microsoft は URL） */
interface EventPage {
  events: ProviderEvent[];
  next?: string;
}

/** 終日の予定の日付（YYYY-MM-DD）を、日本時間の 0:00 にする */
const jstMidnight = (date: string) => new Date(`${date.slice(0, 10)}T00:00:00+09:00`);

const GoogleTime = z.object({ dateTime: z.string().optional(), date: z.string().optional() });
const GoogleEvents = z.object({
  items: z
    .array(
      z.object({
        id: z.string(),
        status: z.string().optional(),
        summary: z.string().optional(),
        location: z.string().optional(),
        start: GoogleTime,
        end: GoogleTime,
      }),
    )
    .default([]),
  nextPageToken: z.string().min(1).optional(),
});

const GraphTime = z.object({ dateTime: z.string() });
const GraphEvents = z.object({
  value: z.array(
    z.object({
      id: z.string(),
      subject: z.string().nullish(),
      isAllDay: z.boolean().optional(),
      isCancelled: z.boolean().optional(),
      location: z.object({ displayName: z.string().nullish() }).nullish(),
      start: GraphTime,
      end: GraphTime,
    }),
  ),
  '@odata.nextLink': z.string().min(1).optional(),
});

/** 日時として読めない予定は落とす */
const valid = (events: ProviderEvent[]) =>
  events.filter((e) => !Number.isNaN(e.start.getTime()) && !Number.isNaN(e.end.getTime()));

interface ProviderSpec {
  service: string;
  scope: string;
  authorizeUrl: string;
  /** 認可 URL に足す項目 */
  authorizeParams: Record<string, string>;
  tokenUrl: string;
  /** 更新のときにスコープを送るか（Microsoft は送る） */
  scopeOnRefresh: boolean;
  revokeUrl?: string;
  eventsUrl(from: Date, to: Date): URL;
  /** 次のページの URL。連携先のホスト以外を指していたら undefined（トークンを送らない） */
  nextUrl(first: URL, next: string): URL | undefined;
  eventsSchema: z.ZodType<EventPage>;
}

function createProvider(
  spec: ProviderSpec,
  client: OAuthClient,
  http: HttpOptions,
): CalendarProviderClient {
  const { service } = spec;
  /** トークンの発行（交換・更新）。invalid_grant は「拒否された」として区別する */
  const token = async (operation: string, params: Record<string, string>) => {
    try {
      return await requestJson(
        {
          service,
          operation,
          method: 'POST',
          url: spec.tokenUrl,
          body: new URLSearchParams({
            client_id: client.clientId,
            client_secret: client.clientSecret,
            ...params,
          }),
          schema: TokenResponse,
        },
        http,
      );
    } catch (error) {
      if (error instanceof ExternalApiError && error.errorType === 'invalid_grant') {
        throw new TokenRejectedError();
      }
      throw error;
    }
  };
  return {
    scope: spec.scope,
    // クライアントシークレットそのものは、この部品の外へ出さない（用途ごとに導いた値を使う）
    signingKey: createHmac('sha256', client.clientSecret).update('oauth-state').digest('base64url'),
    authorizationUrl({ state, codeChallenge, redirectUri }) {
      const url = new URL(spec.authorizeUrl);
      url.search = new URLSearchParams({
        client_id: client.clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        scope: spec.scope,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        ...spec.authorizeParams,
      }).toString();
      return url.toString();
    },
    exchangeCode: ({ code, codeVerifier, redirectUri }) =>
      token('exchangeCode', {
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
      }),
    refresh: (refreshToken) =>
      token('refresh', {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        ...(spec.scopeOnRefresh ? { scope: spec.scope } : {}),
      }),
    async listEvents(accessToken, from, to) {
      const first = spec.eventsUrl(from, to);
      const events: ProviderEvent[] = [];
      try {
        let url: URL | undefined = first;
        for (let page = 0; url && page < MAX_PAGES; page += 1) {
          const result: EventPage = await requestJson(
            {
              service,
              operation: 'listEvents',
              url,
              headers: { authorization: `Bearer ${accessToken}` },
              schema: spec.eventsSchema,
            },
            http,
          );
          events.push(...result.events);
          if (!result.next) return events;
          url = spec.nextUrl(first, result.next);
        }
        // 続きがあるのに取り切れなかった（上限を超えた・次の URL が連携先のものでない）
        throw new ExternalApiError(
          service,
          'listEvents',
          'invalid_response',
          undefined,
          url ? 'too many pages' : 'unexpected next link',
        );
      } catch (error) {
        if (error instanceof ExternalApiError && error.status === 401) {
          throw new TokenRejectedError();
        }
        throw error;
      }
    },
    ...(spec.revokeUrl
      ? {
          async revoke(tokenValue: string, signal?: AbortSignal) {
            await requestJson(
              {
                service,
                operation: 'revoke',
                method: 'POST',
                url: spec.revokeUrl!,
                body: new URLSearchParams({ token: tokenValue }),
                schema: z.unknown(),
                signal,
              },
              // 取り消しは、全体の期限（signal）まで待つ。予定の取得用の短い打ち切りでは切らない
              { ...http, timeoutMs: REVOKE_TIMEOUT_MS },
            );
          },
        }
      : {}),
  };
}

/** 予定の読み取りだけ（カレンダーの一覧・設定は読めない） */
const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';

export const createGoogleCalendar = (
  client: OAuthClient,
  http: HttpOptions = {},
): CalendarProviderClient =>
  createProvider(
    {
      service: 'google-calendar',
      scope: GOOGLE_SCOPE,
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      // 再連携でも必ずリフレッシュトークンをもらう
      authorizeParams: { access_type: 'offline', prompt: 'consent' },
      tokenUrl: 'https://oauth2.googleapis.com/token',
      scopeOnRefresh: false,
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      eventsUrl(from, to) {
        const url = new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');
        url.search = new URLSearchParams({
          timeMin: from.toISOString(),
          timeMax: to.toISOString(),
          // 繰り返しの予定を、1回ごとに分けて受け取る
          singleEvents: 'true',
          orderBy: 'startTime',
          maxResults: '100',
          fields: 'items(id,status,summary,location,start,end),nextPageToken',
        }).toString();
        return url;
      },
      nextUrl(first, next) {
        const url = new URL(first);
        url.searchParams.set('pageToken', next);
        return url;
      },
      eventsSchema: GoogleEvents.transform(({ items, nextPageToken }) => ({
        next: nextPageToken,
        events: valid(
          items
            .filter((e) => e.status !== 'cancelled')
            .flatMap((e) => {
              // 終日の予定は date（終わりは翌日）、それ以外は dateTime（オフセット付き）
              const isAllDay = !e.start.dateTime;
              const start = e.start.dateTime ?? e.start.date;
              const end = e.end.dateTime ?? e.end.date;
              if (!start || !end) return [];
              return [
                {
                  id: e.id,
                  title: e.summary ?? '',
                  isAllDay,
                  start: isAllDay ? jstMidnight(start) : new Date(start),
                  end: isAllDay ? jstMidnight(end) : new Date(end),
                  location: e.location || undefined,
                },
              ];
            }),
        ),
      })),
    },
    client,
    http,
  );

export const createOutlookCalendar = (
  client: OAuthClient,
  http: HttpOptions = {},
): CalendarProviderClient =>
  createProvider(
    {
      service: 'microsoft-graph',
      scope: 'Calendars.Read offline_access',
      authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      authorizeParams: { response_mode: 'query', prompt: 'select_account' },
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      scopeOnRefresh: true,
      eventsUrl(from, to) {
        const url = new URL('https://graph.microsoft.com/v1.0/me/calendarView');
        url.search = new URLSearchParams({
          startDateTime: from.toISOString(),
          endDateTime: to.toISOString(),
          $select: 'id,subject,start,end,isAllDay,location,isCancelled',
          $orderby: 'start/dateTime',
          $top: '100',
        }).toString();
        return url;
      },
      nextUrl(_first, next) {
        // 応答に書かれた URL をそのまま呼ぶので、Graph のホストであることを確かめる
        const url = URL.canParse(next) ? new URL(next) : undefined;
        return url?.origin === GRAPH_ORIGIN ? url : undefined;
      },
      eventsSchema: GraphEvents.transform(({ value, '@odata.nextLink': next }) => ({
        next,
        events: valid(
          value
            .filter((e) => !e.isCancelled)
            .map((e) => {
              // 時刻は UTC で、オフセットなし・小数7桁で返る（例：2026-12-09T01:00:00.0000000。
              // Prefer: outlook.timezone を付けなければ UTC）。
              // 終日の予定は、UTC のまま日付を切り出すと1日ずれる（日本の 12/9 終日は 12/8 15:00 UTC から）ので、
              // 日本時間に直してから日付を求める
              const utc = (t: string) => new Date(`${t.slice(0, 19)}Z`);
              const jstDay = (t: string) => {
                const ms = utc(t).getTime();
                return Number.isNaN(ms)
                  ? ''
                  : new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
              };
              const isAllDay = e.isAllDay ?? false;
              return {
                id: e.id,
                title: e.subject ?? '',
                isAllDay,
                start: isAllDay ? jstMidnight(jstDay(e.start.dateTime)) : utc(e.start.dateTime),
                end: isAllDay ? jstMidnight(jstDay(e.end.dateTime)) : utc(e.end.dateTime),
                location: e.location?.displayName || undefined,
              };
            }),
        ),
      })),
    },
    client,
    http,
  );
