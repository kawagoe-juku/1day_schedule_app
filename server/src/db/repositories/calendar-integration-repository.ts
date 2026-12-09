import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import type { DbExecutor } from '../client.js';
import { calendarIntegration } from '../schema.js';

export type CalendarIntegration = typeof calendarIntegration.$inferSelect;
export type CalendarProvider = 'google' | 'outlook';
/** 世代（generation）は、連携のたびにここで作る（呼び出し側からは渡さない・書き換えない） */
export type NewCalendarIntegration = Omit<
  typeof calendarIntegration.$inferInsert,
  'id' | 'generation' | 'createdAt' | 'updatedAt'
>;
export type CalendarIntegrationUpdate = Partial<
  Omit<NewCalendarIntegration, 'userId' | 'provider'>
>;

/** 利用者・プロバイダーごとに1件。未連携は行なし、解除は行の削除 */
export const calendarIntegrationRepository = (db: DbExecutor) => ({
  async listByUser(userId: string): Promise<CalendarIntegration[]> {
    return db
      .select()
      .from(calendarIntegration)
      .where(eq(calendarIntegration.userId, userId))
      .orderBy(asc(calendarIntegration.provider));
  },

  /**
   * lock のときは、行をロックして読む（SELECT … FOR UPDATE。トランザクションの中で使う）。
   * 確定するまで、ほかの接続からの書き換え（再連携）・削除（解除）を待たせる
   */
  async findByProvider(
    userId: string,
    provider: CalendarProvider,
    lock = false,
  ): Promise<CalendarIntegration | undefined> {
    const query = db
      .select()
      .from(calendarIntegration)
      .where(
        and(eq(calendarIntegration.userId, userId), eq(calendarIntegration.provider, provider)),
      );
    const rows = await (lock ? query.for('update') : query);
    return rows[0];
  },

  /**
   * 連携する。すでに連携済みなら、連携し直したものとして上書きする（連携日時も更新する）。
   * 呼ぶたびに、新しい世代にする（行の ID は同じままなので、前の連携と見分けるのは世代）
   */
  async upsert(values: NewCalendarIntegration): Promise<CalendarIntegration> {
    const now = new Date();
    const generation = randomUUID();
    const rows = await db
      .insert(calendarIntegration)
      .values({ ...values, generation })
      .onConflictDoUpdate({
        target: [calendarIntegration.userId, calendarIntegration.provider],
        set: {
          status: values.status ?? 'connected',
          tokenCiphertext: values.tokenCiphertext,
          generation,
          scope: values.scope ?? null,
          connectedAt: values.connectedAt ?? now,
          lastSyncedAt: values.lastSyncedAt ?? null,
          lastError: values.lastError ?? null,
          updatedAt: now,
        },
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error('calendar_integration の保存に失敗しました');
    return row;
  },

  /** 同期の結果（状態・最終同期日時・直近のエラー）を記録する */
  async update(
    userId: string,
    provider: CalendarProvider,
    values: CalendarIntegrationUpdate,
  ): Promise<CalendarIntegration | undefined> {
    const rows = await db
      .update(calendarIntegration)
      .set(values)
      .where(
        and(eq(calendarIntegration.userId, userId), eq(calendarIntegration.provider, provider)),
      )
      .returning();
    return rows[0];
  },

  /**
   * トークンの書き戻し（アクセストークンの更新）。読んだときの値のままの行だけを書き換える。
   * その間に連携がやり直された・解除されたら、書かずに false（新しい連携のトークンを上書きしない）。
   * 世代は変えない（トークンの更新は、連携のやり直しではない）
   */
  async updateToken(id: number, expected: string, next: string): Promise<boolean> {
    const rows = await db
      .update(calendarIntegration)
      .set({ tokenCiphertext: next })
      .where(and(eq(calendarIntegration.id, id), eq(calendarIntegration.tokenCiphertext, expected)))
      .returning({ id: calendarIntegration.id });
    return rows.length > 0;
  },

  /** 連携解除。予定キャッシュも CASCADE で消える */
  async delete(userId: string, provider: CalendarProvider): Promise<boolean> {
    const rows = await db
      .delete(calendarIntegration)
      .where(
        and(eq(calendarIntegration.userId, userId), eq(calendarIntegration.provider, provider)),
      )
      .returning({ id: calendarIntegration.id });
    return rows.length > 0;
  },
});
