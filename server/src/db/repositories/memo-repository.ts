import { and, desc, eq, gt, lt, sql } from 'drizzle-orm';
import type { DbExecutor } from '../client.js';
import { memo } from '../schema.js';

export type Memo = typeof memo.$inferSelect;
export type NewMemo = Omit<typeof memo.$inferInsert, 'id' | 'createdAt' | 'updatedAt'>;
export type MemoUpdate = Partial<Omit<NewMemo, 'userId'>>;

/** メモを残す期間（作成から7日）。過ぎたものは一覧・計画に出さず、削除バッチが消す */
export const MEMO_RETENTION_MS = 7 * 24 * 3600_000;

export const memoRepository = (db: DbExecutor) => ({
  async create(values: NewMemo): Promise<Memo> {
    const rows = await db.insert(memo).values(values).returning();
    const row = rows[0];
    if (!row) throw new Error('memo の作成に失敗しました');
    return row;
  },

  async findById(userId: string, id: number): Promise<Memo | undefined> {
    const rows = await db
      .select()
      .from(memo)
      .where(and(eq(memo.id, id), eq(memo.userId, userId)));
    return rows[0];
  },

  /** 新しい順。since があれば、それより後に作ったものだけ */
  async listByUser(userId: string, since?: Date): Promise<Memo[]> {
    return db
      .select()
      .from(memo)
      .where(and(eq(memo.userId, userId), since && gt(memo.createdAt, since)))
      .orderBy(desc(memo.createdAt), desc(memo.id));
  },

  /** read を渡すと、読み取った時点から本文・チェックが変わっていないときだけ更新する */
  async update(
    userId: string,
    id: number,
    values: MemoUpdate,
    read?: Pick<Memo, 'memoText' | 'checkedLines'>,
  ): Promise<Memo | undefined> {
    const rows = await db
      .update(memo)
      .set(values)
      .where(
        and(
          eq(memo.id, id),
          eq(memo.userId, userId),
          read && eq(memo.memoText, read.memoText),
          read && sql`${memo.checkedLines} = ${JSON.stringify(read.checkedLines)}::jsonb`,
        ),
      )
      .returning();
    return rows[0];
  },

  async delete(userId: string, id: number): Promise<boolean> {
    const rows = await db
      .delete(memo)
      .where(and(eq(memo.id, id), eq(memo.userId, userId)))
      .returning({ id: memo.id });
    return rows.length > 0;
  },

  /** 自動削除バッチ用：指定の日時より前に作ったメモを、利用者を問わず消す。消した件数を返す */
  async deleteCreatedBefore(before: Date): Promise<number> {
    const rows = await db.delete(memo).where(lt(memo.createdAt, before)).returning({ id: memo.id });
    return rows.length;
  },
});
