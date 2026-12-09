/**
 * カレンダーの予定の取り込み。計画を作るたびに、連携先から今日・明日の予定を取り直して
 * calendar_event を入れ替える（保存済みの内容に頼らない）。
 * トークンは Secrets Manager から読み、期限が近ければ更新する。ログ・DB にトークンを出さない。
 */
import { TokenRejectedError, type CalendarProviderClient } from './adapters/calendar-provider.js';
import { ExternalApiError } from './adapters/http.js';
import type { IntegrationSecrets } from './adapters/integration-secrets.js';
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
  secrets: IntegrationSecrets;
  /** 連携先のクライアント。未設定（OAuth クライアントが未登録）なら undefined */
  provider(provider: CalendarProvider): Promise<CalendarProviderClient | undefined>;
  now?: () => Date;
  /** 取り込めなかった連携を知らせる（理由は種類だけ。トークン・予定の中身は渡さない） */
  onFailure?: (failure: { provider: CalendarProvider; reason: string }) => void;
}

/** アクセストークンの期限まで、この時間を切っていたら更新する */
const REFRESH_MARGIN_MS = 60_000;
const DAY_MS = 24 * 3600_000;
const MAX_TEXT = 255;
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
  /** 再連携が要る状態にする（次回からは、再連携まで連携先を呼ばない） */
  const reject = async (reason: string) => {
    await repositories(deps.db).calendarIntegrations.update(userId, provider, {
      status: 'error',
      lastError: reason,
    });
    return reason;
  };

  if (integration.status === 'error') return 'needs_reconnect';
  const client = await deps.provider(provider);
  if (!client) return 'not_configured';
  let tokens = await deps.secrets.get(userId, provider);
  if (!tokens) return reject('secret_missing');
  try {
    if (Date.parse(tokens.expiresAt) - now < REFRESH_MARGIN_MS) {
      const fresh = await client.refresh(tokens.refreshToken);
      tokens = {
        // 新しいリフレッシュトークンが返ったら（Microsoft）、それに替える
        refreshToken: fresh.refreshToken ?? tokens.refreshToken,
        accessToken: fresh.accessToken,
        expiresAt: new Date(now + fresh.expiresInSeconds * 1000).toISOString(),
      };
      await deps.secrets.put(userId, provider, tokens);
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
        const externalEventId = e.id.slice(0, MAX_TEXT);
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
    await deps.db.transaction(async (tx) => {
      const repos = repositories(tx);
      // 連携先から消えた予定を残さないよう、その日の分を入れ替える
      for (const date of dates) {
        await repos.calendarEvents.deleteByIntegrationAndDate(integration.id, date);
      }
      await repos.calendarEvents.upsertMany([...rows.values()]);
      await repos.calendarIntegrations.update(userId, provider, {
        lastSyncedAt: new Date(now),
        lastError: null,
      });
    });
    return undefined;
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
