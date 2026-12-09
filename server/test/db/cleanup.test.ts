import { describe, expect, it } from 'vitest';
import { runCleanup } from '../../src/batch/cleanup.js';
import { repositories } from '../../src/db/repositories/index.js';
import { useTestDb } from '../helpers/test-db.js';

const U1 = 'sub-user-1';
const U2 = 'sub-user-2';
const HOUR = 3600_000;

describe('削除バッチ', () => {
  const { db, client } = useTestDb();
  const repos = () => repositories(db());

  it('作成から7日を過ぎたメモだけを、利用者を問わず消す（6日23時間は残る）', async () => {
    const now = new Date('2026-12-09T18:00:00Z');
    const memo = async (userId: string, ageMs: number) => {
      await repos().users.ensure(userId);
      const row = await repos().memos.create({ userId, memoText: '卵' });
      await client().query('update memo set created_at = $1 where id = $2', [
        new Date(now.getTime() - ageMs),
        row.id,
      ]);
      return row.id;
    };
    const justOver = await memo(U1, 7 * 24 * HOUR + 1000);
    const other = await memo(U2, 30 * 24 * HOUR);
    const almost = await memo(U1, 6 * 24 * HOUR + 23 * HOUR);
    const fresh = await memo(U2, 0);

    expect(await runCleanup(db(), now)).toEqual({ deletedMemos: 2, deletedCalendarEvents: 0 });
    expect(await repos().memos.findById(U1, justOver)).toBeUndefined();
    expect(await repos().memos.findById(U2, other)).toBeUndefined();
    expect(await repos().memos.findById(U1, almost)).toBeDefined();
    expect(await repos().memos.findById(U2, fresh)).toBeDefined();
    // もう一度動かしても、消すものは無い
    expect(await runCleanup(db(), now)).toEqual({ deletedMemos: 0, deletedCalendarEvents: 0 });
  });

  it('前日以前のカレンダー予定を消す。当日・翌日は残る（日付は日本時間）', async () => {
    await repos().users.ensure(U1);
    const integration = await repos().calendarIntegrations.upsert({
      userId: U1,
      provider: 'google',
      secretName: `integration/${U1}/google`,
      scope: 'calendar.readonly',
    });
    const dates = ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
    await repos().calendarEvents.upsertMany(
      dates.map((eventDate) => ({
        userId: U1,
        calendarIntegrationId: integration.id,
        externalEventId: `e-${eventDate}`,
        eventTitle: '定例',
        eventDate,
        startTime: new Date(`${eventDate}T10:00:00+09:00`),
        endTime: new Date(`${eventDate}T11:00:00+09:00`),
      })),
    );
    const remaining = async () =>
      (
        await Promise.all(dates.map((date) => repos().calendarEvents.listByUserAndDate(U1, date)))
      ).flatMap((events) => events.map((e) => e.eventDate));

    // 日本時間 12/10 の 00:30（UTC ではまだ 12/9）。当日は 12/10
    const result = await runCleanup(db(), new Date('2026-12-09T15:30:00Z'));
    expect(result).toEqual({ deletedMemos: 0, deletedCalendarEvents: 2 });
    expect(await remaining()).toEqual(['2026-12-10', '2026-12-11']);
  });
});
