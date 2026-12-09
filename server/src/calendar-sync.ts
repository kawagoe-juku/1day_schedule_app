/**
 * カレンダーの予定の取り込み。計画を作るたびに、連携先から今日・明日の予定を取り直して
 * calendar_event を入れ替える（保存済みの内容に頼らない）。
 * トークンは DB の暗号文を復号して使い、期限が近ければ更新して書き戻す。平文のトークンを、ログ・DB に出さない。
 */
import { createHash } from 'node:crypto';
import {
  TokenRejectedError,
  createGoogleCalendar,
  createOutlookCalendar,
  type CalendarProviderClient,
} from './adapters/calendar-provider.js';
import { ExternalApiError, type HttpOptions } from './adapters/http.js';
import {
  CALENDAR_PROVIDERS,
  createOAuthClientLoader,
  type SecretsClient,
} from './adapters/integration-secrets.js';
import { mockCalendarProvider } from './adapters/mock.js';
import {
  createKmsTokenCipher,
  localTokenCipher,
  tokenAad,
  type KmsClient,
  type TokenCipher,
} from './adapters/token-cipher.js';
import type { Config } from './config.js';
import { storedCalendar, type CalendarSource } from './agent/context.js';
import type { Db } from './db/client.js';
import type { NewCalendarEvent } from './db/repositories/calendar-event-repository.js';
import type {
  CalendarIntegration,
  CalendarProvider,
} from './db/repositories/calendar-integration-repository.js';
import { repositories } from './db/repositories/index.js';

export interface CalendarDeps {
  db: Db;
  /** トークンの暗号化・復号（DB に置く値を作る・読む） */
  cipher: TokenCipher;
  /** 連携先のクライアント。未設定（OAuth クライアントが未登録）なら undefined */
  provider(provider: CalendarProvider): Promise<CalendarProviderClient | undefined>;
  now?: () => Date;
  /** 取り込めなかった連携を知らせる（理由は種類だけ。トークン・予定の中身は渡さない） */
  onFailure?: (failure: { provider: CalendarProvider; reason: string }) => void;
}

/**
 * 設定から、連携に使うものを組み立てる。使えない環境（DB なし・INTEGRATION_KMS_KEY_ID なし）では undefined。
 * KMS もここでは呼ばない（トークンを読み書きするときに呼ぶ）。
 * OAuth クライアントはここでは読まない（使うときに読む。未登録でもサーバは起動し、「連携する」だけが使えない）
 */
export function createCalendarDeps(
  config: Pick<
    Config,
    | 'MOCK_EXTERNAL'
    | 'INTEGRATION_KMS_KEY_ID'
    | 'GOOGLE_OAUTH_SECRET_NAME'
    | 'MS_OAUTH_SECRET_NAME'
    | 'AWS_REGION'
  >,
  db: Db | undefined,
  options: {
    /** 連携先の呼び出し方（計画の期限に収めるため、短いタイムアウト・リトライなしにする） */
    http?: HttpOptions;
    /** テスト用。Secrets Manager の呼び出し口 */
    secretsClient?: SecretsClient;
    /** テスト用。KMS の呼び出し口 */
    kmsClient?: KmsClient;
    /** 取り込めなかった・OAuth クライアントを読めなかったときに知らせる（理由は種類だけ） */
    onFailure?: (failure: { provider: CalendarProvider; reason: string }) => void;
  } = {},
): CalendarDeps | undefined {
  if (!db) return undefined;
  const { onFailure } = options;
  // モックのときは、設定があっても実物を呼ばない
  if (config.MOCK_EXTERNAL) {
    return {
      db,
      cipher: localTokenCipher(),
      provider: async (provider) => mockCalendarProvider(provider),
      onFailure,
    };
  }
  if (!config.INTEGRATION_KMS_KEY_ID) return undefined;
  const aws = { region: config.AWS_REGION, client: options.secretsClient };
  const clients = {
    google: {
      secretName: config.GOOGLE_OAUTH_SECRET_NAME,
      keys: { id: 'GOOGLE_CLIENT_ID', secret: 'GOOGLE_CLIENT_SECRET' },
      create: createGoogleCalendar,
    },
    outlook: {
      secretName: config.MS_OAUTH_SECRET_NAME,
      keys: { id: 'MS_CLIENT_ID', secret: 'MS_CLIENT_SECRET' },
      create: createOutlookCalendar,
    },
  };
  const providerOf = (secretName: string) =>
    CALENDAR_PROVIDERS.find((p) => clients[p].secretName === secretName);
  const load = createOAuthClientLoader({
    ...aws,
    onFailure(secretName, reason) {
      const provider = providerOf(secretName);
      if (provider) onFailure?.({ provider, reason: `oauth_client_${reason}` });
    },
  });
  return {
    db,
    cipher: createKmsTokenCipher({
      keyId: config.INTEGRATION_KMS_KEY_ID,
      region: config.AWS_REGION,
      client: options.kmsClient,
    }),
    async provider(provider) {
      const { secretName, keys, create } = clients[provider];
      const client = secretName ? await load(secretName, keys) : undefined;
      return client && create(client, options.http);
    },
    onFailure,
  };
}

/** 解除・退会のとき、連携先での許可の取り消し（復号を含む）を待つ時間の上限 */
export const REVOKE_TIMEOUT_MS = 3000;

/**
 * 期限つきで実行する。時間内に終われば true。
 * 期限が来たら、signal で処理側に知らせて（その先の呼び出しを始めない・進行中の要求を中断する）、待つのをやめて false
 */
export async function withinDeadline(
  run: (signal: AbortSignal) => Promise<unknown>,
  ms: number,
): Promise<boolean> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      run(controller.signal).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** アクセストークンの期限まで、この時間を切っていたら更新する */
const REFRESH_MARGIN_MS = 60_000;
const DAY_MS = 24 * 3600_000;
const MAX_TEXT = 255;
/** 取り込みの間に、連携が解除・やり直しされた（結果は捨てた） */
const SUPERSEDED = 'superseded';
const jstMidnight = (date: string) => new Date(`${date}T00:00:00+09:00`).getTime();

/** 1つの連携を取り込む。失敗の理由を返す（成功なら undefined） */
async function syncOne(
  deps: CalendarDeps,
  integration: CalendarIntegration,
  dates: string[],
): Promise<string | undefined> {
  const { userId } = integration;
  const provider = integration.provider as CalendarProvider;
  const now = (deps.now?.() ?? new Date()).getTime();
  /**
   * 再連携が要る状態にする（次回からは、再連携まで連携先を呼ばない）。
   * 取り込み済みの予定も消す（切れた連携の古い予定を、計画や API に出さない）
   */
  const reject = (reason: string) =>
    deps.db.transaction(async (tx) => {
      const repos = repositories(tx);
      if (!(await isCurrent(repos, true))) return SUPERSEDED;
      await repos.calendarIntegrations.update(userId, provider, {
        status: 'error',
        lastError: reason,
      });
      await repos.calendarEvents.deleteByIntegration(integration.id);
      return reason;
    });
  /**
   * この取り込みの間に、連携が解除・やり直しされていないか（世代は、連携のたびに変わる。
   * 連携日時はミリ秒までなので、同じミリ秒の再連携を見分けられない）。
   * 変わっていたら、古い連携の結果（予定・状態）を新しい連携に書かない。
   * 書き込むトランザクションの中では、行をロックして確かめる（確かめたあと・書く前に、再連携が割り込まない。
   * 再連携・解除は、こちらの確定を待ってから行を上書き・削除し、予定も消す）
   */
  const isCurrent = async (repos: ReturnType<typeof repositories>, lock = false) => {
    const row = await repos.calendarIntegrations.findByProvider(userId, provider, lock);
    return row?.id === integration.id && row.generation === integration.generation;
  };

  if (integration.status === 'error') return 'needs_reconnect';
  const client = await deps.provider(provider);
  if (!client) return 'not_configured';
  try {
    // 読めない値（壊れている・書き換えられた・別の行から写された・鍵が違う）は、再連携が要る状態にする。
    // KMS の一時的な失敗は例外になり、下で「一時的な失敗」として扱う
    let tokens = await deps.cipher.decrypt(integration.tokenCiphertext, tokenAad(userId, provider));
    if (!tokens) return await reject('token_unreadable');
    if (Date.parse(tokens.expiresAt) - now < REFRESH_MARGIN_MS) {
      const fresh = await client.refresh(tokens.refreshToken);
      tokens = {
        // 新しいリフレッシュトークンが返ったら（Microsoft）、それに替える
        refreshToken: fresh.refreshToken ?? tokens.refreshToken,
        accessToken: fresh.accessToken,
        expiresAt: new Date(now + fresh.expiresInSeconds * 1000).toISOString(),
      };
      // 読んだときの値のままの行にだけ書く（更新の間に解除・再連携・退会されていたら書かれず、
      // この結果は捨てる。新しい連携のトークンは上書きしない）
      const repos = repositories(deps.db);
      const written = await repos.calendarIntegrations.updateToken(
        integration.id,
        integration.tokenCiphertext,
        await deps.cipher.encrypt(tokens, tokenAad(userId, provider)),
      );
      // 同じ連携の別の取り込みが先に書いただけなら、手元のトークンで続ける
      if (!written && !(await isCurrent(repos))) return SUPERSEDED;
    }
    const events = await client.listEvents(
      tokens.accessToken,
      new Date(jstMidnight(dates[0]!)),
      new Date(jstMidnight(dates.at(-1)!) + DAY_MS),
    );

    // 日付ごとに、その日に重なる部分を1行にする（日をまたぐ予定は、日ごとに分かれる）
    const rows = new Map<string, NewCalendarEvent>();
    for (const date of dates) {
      const dayStart = jstMidnight(date);
      const dayEnd = dayStart + DAY_MS;
      for (const e of events) {
        const start = e.start.getTime();
        const end = Math.max(e.end.getTime(), start);
        // 長さの無い予定（開始＝終了）は、開始の日に入れる
        if (start >= dayEnd || (start < dayStart && end <= dayStart)) continue;
        // 長すぎる ID は切らずに、固定長のダイジェストにする（切ると、別の予定が同じキーになりうる）
        const externalEventId =
          e.id.length > MAX_TEXT
            ? `sha256:${createHash('sha256').update(e.id).digest('hex')}`
            : e.id;
        rows.set(`${date} ${externalEventId}`, {
          userId,
          calendarIntegrationId: integration.id,
          externalEventId,
          eventTitle: (e.title.trim() || '（件名なし）').slice(0, MAX_TEXT),
          eventDate: date,
          isAllDay: e.isAllDay,
          startTime: new Date(Math.max(start, dayStart)),
          endTime: new Date(Math.min(end, dayEnd)),
          location: e.location?.slice(0, MAX_TEXT) ?? null,
        });
      }
    }
    return await deps.db.transaction(async (tx) => {
      const repos = repositories(tx);
      if (!(await isCurrent(repos, true))) return SUPERSEDED;
      // 連携先から消えた予定を残さないよう、その日の分を入れ替える
      for (const date of dates) {
        await repos.calendarEvents.deleteByIntegrationAndDate(integration.id, date);
      }
      await repos.calendarEvents.upsertMany([...rows.values()]);
      await repos.calendarIntegrations.update(userId, provider, {
        lastSyncedAt: new Date(now),
        lastError: null,
      });
      return undefined;
    });
  } catch (error) {
    if (error instanceof TokenRejectedError) return reject('token_rejected');
    // 一時的な失敗（タイムアウト・5xx など）では状態を変えない（次回また試す）。
    // 外部 API の失敗の文は「どの呼び出しが・どの種類で」だけ（http.ts）。ほかは種類の名前だけを残す
    return error instanceof ExternalApiError ? error.message : 'failed';
  }
}

/** 利用者の連携をすべて取り込む（並行）。連携の数と、取り込めなかった数を返す */
export async function syncCalendars(
  deps: CalendarDeps,
  userId: string,
  dates: string[],
): Promise<{ total: number; failed: number }> {
  const integrations = await repositories(deps.db).calendarIntegrations.listByUser(userId);
  const reasons = await Promise.all(
    integrations.map(async (integration) => {
      const reason = await syncOne(deps, integration, dates).catch(() => 'failed');
      if (reason) {
        deps.onFailure?.({ provider: integration.provider as CalendarProvider, reason });
      }
      return reason;
    }),
  );
  return { total: integrations.length, failed: reasons.filter(Boolean).length };
}

/**
 * 計画生成の予定の取得元：連携先から取り直してから、保存済みの予定を返す。
 * 一部だけ失敗したときは、取れた分と保存済みの分で続ける。すべて失敗したら例外（呼び出し側が「予定なし」で続ける）
 */
export const syncedCalendar = (deps: CalendarDeps): CalendarSource => ({
  async list(userId, dates) {
    const { total, failed } = await syncCalendars(deps, userId, dates);
    if (total > 0 && failed === total) throw new Error('calendar sync failed');
    return storedCalendar(repositories(deps.db)).list(userId, dates);
  },
});
