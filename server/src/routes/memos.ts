/**
 * メモ・買い物リストの API（/api/memos）。
 * メモは作成から7日で消える。期限を過ぎたものは、削除バッチが消す前でも「無いもの」として扱う。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { toIso } from '../agent/time.js';
import type { Db } from '../db/client.js';
import { repositories } from '../db/repositories/index.js';
import { MEMO_RETENTION_MS, type Memo } from '../db/repositories/memo-repository.js';
import { notFound, unauthorized, validationError } from '../errors.js';
import { multilineText, parseInput } from '../validation.js';

/** メモ・ルーティンの API が使うもの */
export interface RecordRouteOptions {
  /** DB が未設定の環境では undefined（API は 500 を返す） */
  db?: Db;
  /** テスト用。現在時刻 */
  now?: () => Date;
}

// ID は PostgreSQL の integer。範囲を超える値は、検索の前に 400 にする
export const recordId = z.coerce.number().int().positive().max(2_147_483_647);
const MemoId = z.object({ memoId: recordId });

/** 本文。文字数は、DB（varchar(255)）と同じく符号位置で数える（絵文字1つが1文字） */
const memoText = () =>
  multilineText()
    .refine((value) => value.trim() !== '', { message: 'メモ本文を入力してください' })
    .refine((value) => [...value].length <= 255, { message: '255文字以内で入力してください' });
const MemoCreate = z.strictObject({ memoText: memoText() });
const MemoUpdate = z
  .strictObject({
    memoText: memoText().optional(),
    checkedLines: z
      .array(z.number().int().min(0))
      .refine((lines) => new Set(lines).size === lines.length, {
        message: '同じ行を重ねて指定できません',
      })
      .optional(),
  })
  .refine((body) => body.memoText !== undefined || body.checkedLines !== undefined, {
    message: '更新する項目を指定してください',
  });

/** DB の行を、API 仕様（openapi.yaml）の Memo にする */
const toMemo = (row: Memo) => ({
  id: row.id,
  memoText: row.memoText,
  checkedLines: row.checkedLines,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
  expiresAt: toIso(new Date(row.createdAt.getTime() + MEMO_RETENTION_MS)),
});

export async function memoRoutes(app: FastifyInstance, opts: RecordRouteOptions): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const repos = () => {
    if (!opts.db) throw new Error('メモの API に必要な設定（DATABASE_URL）がありません');
    return repositories(opts.db);
  };
  /** これより前に作ったメモは、期限切れ */
  const since = () => new Date(now().getTime() - MEMO_RETENTION_MS);

  app.get('/api/memos', async (request) => {
    if (!request.user) throw unauthorized();
    const rows = await repos().memos.listByUser(request.user.sub, since());
    return { items: rows.map(toMemo) };
  });

  app.post('/api/memos', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const body = parseInput(MemoCreate, request.body);
    const { users, memos } = repos();
    // 利用者の行（外部キー）が無ければ作る。プロファイルを一度も開いていない利用者でも保存できる
    await users.ensure(request.user.sub);
    const row = await memos.create({ userId: request.user.sub, memoText: body.memoText });
    return reply.code(201).send(toMemo(row));
  });

  app.put('/api/memos/:memoId', async (request) => {
    if (!request.user) throw unauthorized();
    const { memoId } = parseInput(MemoId, request.params);
    const body = parseInput(MemoUpdate, request.body);
    const { memos } = repos();
    // 読み取りから更新までに同じメモが変わっていたら、読み直して確かめ直す（古い行数でチェックを保存しない）
    for (;;) {
      const current = await memos.findById(request.user.sub, memoId);
      if (!current || current.createdAt <= since()) throw notFound();

      // 行の番号は、本文を \n で分けた添字（0始まり。空行も数える）
      const lineCount = (body.memoText ?? current.memoText).split('\n').length;
      if (body.checkedLines?.some((line) => line >= lineCount)) {
        throw validationError([{ field: 'checkedLines', message: '本文に無い行は指定できません' }]);
      }
      // 本文だけを変えたときは、行数を超えるチェックを落とす
      const checkedLines = (body.checkedLines ?? current.checkedLines)
        .filter((line) => line < lineCount)
        .sort((a, b) => a - b);
      const updated = await memos.update(
        request.user.sub,
        memoId,
        { memoText: body.memoText, checkedLines },
        current,
      );
      if (updated) return toMemo(updated);
    }
  });

  app.delete('/api/memos/:memoId', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const { memoId } = parseInput(MemoId, request.params);
    if (!(await repos().memos.delete(request.user.sub, memoId))) throw notFound();
    return reply.code(204).send();
  });
}
