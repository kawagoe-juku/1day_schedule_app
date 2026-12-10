/**
 * カレンダー連携の API（連携の一覧・開始・コールバック・解除、今日の予定）。
 * OAuth は認可コード＋PKCE。state は乱数だけ（URL はアクセスログに残るので、利用者の ID などを入れない）。
 * だれの・どの連携先の・いつまでの開始かは、署名つきの Cookie（HttpOnly）に持ち、サーバには保存しない。
 * トークン・認可コード・state・クライアントシークレットは、ログにも応答にも出さない
 * （コールバックの失敗は理由の種類だけをログに残し、画面へは決まった3つの結果だけを返す）。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { ExternalApiError } from '../adapters/http.js';
import { CALENDAR_PROVIDERS } from '../adapters/integration-secrets.js';
import { tokenAad } from '../adapters/token-cipher.js';
import { jstDate, toIso } from '../agent/time.js';
import { REVOKE_TIMEOUT_MS, withinDeadline, type CalendarDeps } from '../calendar-sync.js';
import type { Db } from '../db/client.js';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import { repositories } from '../db/repositories/index.js';
import { featureDisabled, unauthorized } from '../errors.js';
import { parseInput } from '../validation.js';

export interface IntegrationRouteOptions {
  /** DB が未設定の環境では undefined（一覧は未連携、予定は空を返す） */
  db?: Db;
  /** 連携に使うもの。使えない環境では undefined（「連携する」は 501） */
  calendar?: CalendarDeps;
  /** 利用者から見たこのアプリの URL（リダイレクト URI と、連携後の戻り先） */
  publicBaseUrl: string;
  /** テスト用。現在時刻 */
  now?: () => Date;
}

const ProviderParam = z.object({ provider: z.enum(CALENDAR_PROVIDERS) });
const CallbackQuery = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
});
const StatePayload = z.object({ u: z.string(), p: z.string(), n: z.string(), e: z.number() });

/** 連携を始めてから、コールバックが戻るまでに待つ時間 */
const STATE_TTL_SECONDS = 600;
/** 連携後に戻る画面（固定。外から渡された URL へは飛ばさない） */
const RETURN_PATH = '/settings';

const hmac = (key: string, value: string) =>
  createHmac('sha256', key).update(value).digest('base64url');
/** PKCE の verifier。保存せず、開始時とコールバックで同じ計算をする */
const codeVerifier = (key: string, nonce: string) => hmac(key, `pkce.${nonce}`);
/** 長さはバイト数で比べる（文字数が同じでも、ASCII 以外を含むとバイト数が違い、timingSafeEqual が例外を投げる） */
const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Cookie に入れる「開始の記録」（利用者・連携先・乱数・期限）に署名を付ける */
function signStart(key: string, payload: z.infer<typeof StatePayload>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmac(key, body)}`;
}
/** 署名を確かめて中身を返す。署名・形が違えば undefined（期限・プロバイダーは呼び出し側で確かめる） */
function readStart(key: string, value: string): z.infer<typeof StatePayload> | undefined {
  const [body, signature, ...rest] = value.split('.');
  if (!body || !signature || rest.length > 0 || !safeEqual(signature, hmac(key, body))) {
    return undefined;
  }
  try {
    return StatePayload.safeParse(JSON.parse(Buffer.from(body, 'base64url').toString())).data;
  } catch {
    return undefined;
  }
}

export async function integrationRoutes(
  app: FastifyInstance,
  opts: IntegrationRouteOptions,
): Promise<void> {
  const { calendar, publicBaseUrl } = opts;
  const db = opts.db ?? calendar?.db;
  const now = opts.now ?? calendar?.now ?? (() => new Date());
  const redirectUri = (provider: CalendarProvider) =>
    `${publicBaseUrl}/api/integrations/${provider}/callback`;
  const secure = publicBaseUrl.startsWith('https:');
  /**
   * Cookie の名前。連携先ごとに分ける（片方の開始が、もう片方を上書きしない）。
   * https では __Host- を付け、親ドメインを共有するほかのサイトから上書きできないようにする
   * （__Host- は Secure・Path=/・Domain なしが条件。手元の http では使えない）
   */
  const cookieName = (provider: CalendarProvider) =>
    `${secure ? '__Host-' : ''}oauth_n_${provider}`;
  const cookie = (provider: CalendarProvider, value: string, maxAge: number) =>
    `${cookieName(provider)}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}` +
    (secure ? '; Secure' : '');

  app.get('/api/integrations', async (request) => {
    if (!request.user) throw unauthorized();
    const rows = db ? await repositories(db).calendarIntegrations.listByUser(request.user.sub) : [];
    return {
      items: CALENDAR_PROVIDERS.map((provider) => {
        const row = rows.find((r) => r.provider === provider);
        return {
          provider,
          status: row?.status ?? 'not_connected',
          connectedAt: row ? toIso(row.connectedAt) : null,
          lastSyncedAt: row?.lastSyncedAt ? toIso(row.lastSyncedAt) : null,
        };
      }),
    };
  });

  app.post('/api/integrations/:provider', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const { provider } = parseInput(ProviderParam, request.params);
    // 連携が使えない環境・OAuth クライアントが未登録の間は「準備中」として返す
    const client = await calendar?.provider(provider);
    if (!calendar || !client) throw featureDisabled();
    // コールバックで連携の行を作れるよう、利用者の行を用意しておく
    await repositories(calendar.db).users.ensure(request.user.sub);

    // state は乱数だけ。利用者との結び付けは Cookie 側に持つ
    const nonce = randomBytes(16).toString('base64url');
    const started = signStart(client.signingKey, {
      u: request.user.sub,
      p: provider,
      n: nonce,
      e: Math.floor(now().getTime() / 1000) + STATE_TTL_SECONDS,
    });
    const codeChallenge = createHash('sha256')
      .update(codeVerifier(client.signingKey, nonce))
      .digest('base64url');
    void reply
      .header('set-cookie', cookie(provider, started, STATE_TTL_SECONDS))
      .header('cache-control', 'no-store');
    return {
      authorizationUrl: client.authorizationUrl({
        state: nonce,
        codeChallenge,
        redirectUri: redirectUri(provider),
      }),
    };
  });

  /**
   * 連携先の同意画面から戻ってくる先（ブラウザの移動なので、認証ヘッダーは無い）。
   * どの結果でも、設定画面へ 302 で戻す。Cookie の署名・期限と state の一致を確かめるまで、連携先は呼ばない
   */
  app.get(
    '/api/integrations/:provider/callback',
    { config: { public: true } },
    async (request, reply) => {
      const { provider } = parseInput(ProviderParam, request.params);
      const finish = (result: 'connected' | 'denied' | 'error'): FastifyReply =>
        reply
          .header('set-cookie', cookie(provider, '', 0))
          .header('cache-control', 'no-store')
          .redirect(`${publicBaseUrl}${RETURN_PATH}?integration=${result}`);
      const fail = (reason: string) => {
        request.log.warn({ provider, reason }, 'calendar integration callback failed');
        return finish('error');
      };

      const query = CallbackQuery.safeParse(request.query).data;
      const client = await calendar?.provider(provider);
      if (!calendar || !client) return fail('not_configured');
      // 始めた人のブラウザでだけ完了できる（他人に自分のカレンダーを結び付けさせない）
      const started = new RegExp(`(?:^|;\\s*)${cookieName(provider)}=([A-Za-z0-9_.-]+)`).exec(
        request.headers.cookie ?? '',
      )?.[1];
      const state = started ? readStart(client.signingKey, started) : undefined;
      if (!state || state.p !== provider) return fail('invalid_cookie');
      if (state.e * 1000 <= now().getTime()) return fail('state_expired');
      if (!query?.state || !safeEqual(query.state, state.n)) return fail('state_mismatch');

      if (query?.error) {
        return query.error === 'access_denied' ? finish('denied') : fail('provider_error');
      }
      if (!query?.code) return fail('no_code');
      const repos = repositories(calendar.db);
      try {
        // 連携を始めたあとで退会していたら、何も作らない
        if (!(await repos.users.findById(state.u))) return fail('user_gone');
        const tokens = await client.exchangeCode({
          code: query.code,
          codeVerifier: codeVerifier(client.signingKey, state.n),
          redirectUri: redirectUri(provider),
        });
        // リフレッシュトークンが無いと、1時間で使えなくなる
        if (!tokens.refreshToken) return fail('no_refresh_token');
        const tokenCiphertext = await calendar.cipher.encrypt(
          {
            refreshToken: tokens.refreshToken,
            accessToken: tokens.accessToken,
            expiresAt: new Date(now().getTime() + tokens.expiresInSeconds * 1000).toISOString(),
          },
          tokenAad(state.u, provider),
        );
        // 再連携では、行の上書きで前のトークンが消える。前の連携（別のアカウントかもしれない）の
        // 取り込み済みの予定も、行の書き換えと一緒に消す。最終取得の時刻も空に戻る（upsert）
        await calendar.db.transaction(async (tx) => {
          const inTx = repositories(tx);
          const row = await inTx.calendarIntegrations.upsert({
            userId: state.u,
            provider,
            tokenCiphertext,
            scope: client.scope,
          });
          await inTx.calendarEvents.deleteByIntegration(row.id);
          // 連携したら、予定を計画に使う（「カレンダー予定の利用」の同意をオンにする。再連携でも同じ。
          // 解除してもオフには戻さない。使いたくなければ、設定でオフにできる）
          await inTx.users.update(state.u, { calendarUsageConsent: true });
        });
      } catch (error) {
        // 外部 API の失敗の文は「どの呼び出しが・どの種類で」だけ（http.ts）。ほかは種類の名前だけを残す
        return fail(
          error instanceof ExternalApiError
            ? error.message
            : error instanceof Error
              ? error.name
              : 'failed',
        );
      }
      return finish('connected');
    },
  );

  /**
   * 解除。連携先での取り消し（Google だけ。失敗しても・10秒を超えても続ける）→ 行（トークンも、予定も CASCADE で消える）の順
   */
  app.delete('/api/integrations/:provider', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const userId = request.user.sub;
    const { provider } = parseInput(ProviderParam, request.params);
    const repos = db && repositories(db);
    const row = await repos?.calendarIntegrations.findByProvider(userId, provider);
    if (repos && row) {
      const revoke = async (signal: AbortSignal) => {
        try {
          const client = await calendar?.provider(provider);
          if (calendar && client?.revoke) {
            const tokens = await calendar.cipher.decrypt(
              row.tokenCiphertext,
              tokenAad(userId, provider),
              signal,
            );
            // 期限を過ぎていたら、取り消しを始めない（遅れて届いた取り消しが、その間の再連携の許可まで消さないように）
            if (tokens && !signal.aborted) await client.revoke(tokens.refreshToken, signal);
          }
        } catch {
          if (!signal.aborted) request.log.warn({ provider }, 'calendar token revoke failed');
        }
      };
      // 待ちきれなければ、取り消しをあきらめて行を消す（期限のあとは、取り消しの要求を送らない・中断する）
      if (!(await withinDeadline(revoke, REVOKE_TIMEOUT_MS))) {
        request.log.warn({ provider, reason: 'timeout' }, 'calendar token revoke failed');
      }
      await repos.calendarIntegrations.delete(userId, provider);
    }
    return reply.code(204).send();
  });

  /** 保存済みの、今日（日本時間）の予定。ここでは連携先へ取りにいかない（取り直すのは計画を作るとき） */
  app.get('/api/calendar/events', async (request) => {
    if (!request.user) throw unauthorized();
    if (!db) return { items: [] };
    const repos = repositories(db);
    const user = await repos.users.ensure(request.user.sub);
    if (!user.calendarUsageConsent) return { items: [] };
    const [events, integrations] = await Promise.all([
      repos.calendarEvents.listByUserAndDate(user.id, jstDate(now())),
      repos.calendarIntegrations.listByUser(user.id),
    ]);
    const providerOf = new Map(integrations.map((i) => [i.id, i.provider]));
    return {
      items: events.map((e) => ({
        id: e.id,
        provider: providerOf.get(e.calendarIntegrationId),
        title: e.eventTitle,
        isAllDay: e.isAllDay,
        startTime: toIso(e.startTime),
        endTime: toIso(e.endTime),
        location: e.location,
      })),
    };
  });
}
