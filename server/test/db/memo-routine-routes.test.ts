import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import type { Db } from '../../src/db/client.js';
import { memo } from '../../src/db/schema.js';
import { schemaErrors } from '../helpers/openapi.js';
import { AUTH, fakeVerifier } from '../helpers/route-app.js';
import { useTestDb } from '../helpers/test-db.js';

const config = loadConfig({ NODE_ENV: 'test' });
/** 別の利用者 */
const OTHER = { authorization: 'Bearer token-user-456' };
const DAY = 24 * 3600_000;

describe('メモ・ルーティンの API（実際の DB に保存する）', () => {
  const { db } = useTestDb();
  let app: FastifyInstance | undefined;
  let now = new Date('2026-12-09T03:00:00Z');
  afterEach(async () => {
    await app?.close();
    app = undefined;
    now = new Date('2026-12-09T03:00:00Z');
  });

  const send = async (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    payload?: object,
    headers = AUTH,
  ) => {
    app ??= await buildApp({
      config,
      verifier: fakeVerifier,
      records: { db: db() as unknown as Db, now: () => now },
      logger: false,
    });
    return app.inject({ method, url, headers, payload });
  };
  const list = async (url: string, headers = AUTH) =>
    (await send('GET', url, undefined, headers)).json().items as Record<string, unknown>[];

  describe('メモ', () => {
    it('同じメモへの更新が重なっても、本文に無い行のチェックは保存しない', async () => {
      const { id } = (await send('POST', '/api/memos', { memoText: '卵\nパン\n牛乳' })).json();
      // 両方が3行の本文を読んでから、本文を1行にする更新が先に保存される
      const [shorten, check] = await Promise.all([
        send('PUT', `/api/memos/${id}`, { memoText: '卵' }),
        send('PUT', `/api/memos/${id}`, { checkedLines: [2] }),
      ]);
      expect([shorten.statusCode, check.statusCode]).toEqual([200, 400]);
      expect((await list('/api/memos'))[0]).toMatchObject({ memoText: '卵', checkedLines: [] });
    });

    it('作成・一覧・本文の更新・チェック・削除ができる', async () => {
      const created = await send('POST', '/api/memos', { memoText: '卵\r\nパン\n牛乳' });
      expect(created.statusCode).toBe(201);
      const first = created.json();
      expect(schemaErrors('Memo', first)).toEqual([]);
      expect(first).toMatchObject({ memoText: '卵\nパン\n牛乳', checkedLines: [] });
      // 自動で消える日時は、作成の7日後
      expect(Date.parse(first.expiresAt) - Date.parse(first.createdAt)).toBe(7 * DAY);

      const second = (await send('POST', '/api/memos', { memoText: '😀・電池' })).json();
      const all = await send('GET', '/api/memos');
      expect(schemaErrors('MemoList', all.json())).toEqual([]);
      // 新しい順
      expect(all.json().items.map((m: { id: number }) => m.id)).toEqual([second.id, first.id]);

      const checked = await send('PUT', `/api/memos/${first.id}`, { checkedLines: [2, 1] });
      expect(checked.statusCode).toBe(200);
      expect(schemaErrors('Memo', checked.json())).toEqual([]);
      expect(checked.json()).toMatchObject({ memoText: '卵\nパン\n牛乳', checkedLines: [1, 2] });

      // 本文に無い行は指定できない
      const beyond = await send('PUT', `/api/memos/${first.id}`, { checkedLines: [3] });
      expect(beyond.statusCode).toBe(400);
      expect(beyond.json().error.details[0].field).toBe('checkedLines');
      // 本文と同時なら、更新後の行数で確かめる
      const both = await send('PUT', `/api/memos/${first.id}`, {
        memoText: '卵\nパン\n牛乳\n米',
        checkedLines: [3],
      });
      expect(both.json()).toMatchObject({ memoText: '卵\nパン\n牛乳\n米', checkedLines: [3] });

      // 本文だけを短くすると、行数を超えるチェックが落ちる
      await send('PUT', `/api/memos/${first.id}`, { checkedLines: [0, 3] });
      const shorter = await send('PUT', `/api/memos/${first.id}`, { memoText: '卵\nパン' });
      expect(shorter.json()).toMatchObject({ memoText: '卵\nパン', checkedLines: [0] });
      // チェックの解除
      const cleared = await send('PUT', `/api/memos/${first.id}`, { checkedLines: [] });
      expect(cleared.json().checkedLines).toEqual([]);

      expect((await send('DELETE', `/api/memos/${first.id}`)).statusCode).toBe(204);
      expect((await send('DELETE', `/api/memos/${first.id}`)).statusCode).toBe(404);
      expect((await list('/api/memos')).map((m) => m.id)).toEqual([second.id]);
    });

    it('作成から7日を過ぎたメモは、一覧に出ず、更新もできない', async () => {
      const kept = (await send('POST', '/api/memos', { memoText: '残る' })).json();
      const expired = (await send('POST', '/api/memos', { memoText: '期限切れ' })).json();
      const at = (ms: number) => ({ createdAt: new Date(now.getTime() - ms) });
      await db()
        .update(memo)
        .set(at(7 * DAY - 3600_000))
        .where(eq(memo.id, kept.id));
      await db()
        .update(memo)
        .set(at(7 * DAY))
        .where(eq(memo.id, expired.id));

      expect((await list('/api/memos')).map((m) => m.id)).toEqual([kept.id]);
      const put = await send('PUT', `/api/memos/${expired.id}`, { checkedLines: [0] });
      expect(put.statusCode).toBe(404);
    });
  });

  describe('ルーティン', () => {
    it('登録・一覧・更新・スキップ・削除ができる', async () => {
      const created = await send('POST', '/api/routines', {
        routineName: ' 通院 ',
        locationName: '渋谷駅',
        startTime: '10:00',
        endTime: '11:00',
      });
      expect(created.statusCode).toBe(201);
      const first = created.json();
      expect(schemaErrors('Routine', first)).toEqual([]);
      expect(first).toMatchObject({
        routineName: '通院',
        locationName: '渋谷駅',
        startTime: '10:00',
        endTime: '11:00',
        skippedToday: false,
      });
      const second = (await send('POST', '/api/routines', { routineName: '散歩' })).json();
      expect(second).toMatchObject({ locationName: null, startTime: null, endTime: null });

      const all = await send('GET', '/api/routines');
      expect(schemaErrors('RoutineList', all.json())).toEqual([]);
      // 登録順
      expect(all.json().items.map((r: { id: number }) => r.id)).toEqual([first.id, second.id]);

      // スキップは今日（日本時間）だけ。更新しても変わらず、翌日は自動で戻る
      const skipped = await send('PUT', `/api/routines/${first.id}/skip`, { skipped: true });
      expect(schemaErrors('Routine', skipped.json())).toEqual([]);
      expect(skipped.json().skippedToday).toBe(true);

      // 更新は全体の置き換え。省いた場所・時刻は未設定になる
      const updated = await send('PUT', `/api/routines/${first.id}`, { routineName: '歯医者' });
      expect(updated.json()).toMatchObject({
        routineName: '歯医者',
        locationName: null,
        startTime: null,
        endTime: null,
        skippedToday: true,
      });

      // 日本時間で日付が変わる（UTC では同じ日の 15:00）
      now = new Date('2026-12-09T15:00:00Z');
      expect((await list('/api/routines'))[0]?.skippedToday).toBe(false);
      now = new Date('2026-12-09T14:59:00Z');
      expect((await list('/api/routines'))[0]?.skippedToday).toBe(true);

      const resumed = await send('PUT', `/api/routines/${first.id}/skip`, { skipped: false });
      expect(resumed.json().skippedToday).toBe(false);

      expect((await send('DELETE', `/api/routines/${first.id}`)).statusCode).toBe(204);
      expect((await send('DELETE', `/api/routines/${first.id}`)).statusCode).toBe(404);
      expect((await list('/api/routines')).map((r) => r.id)).toEqual([second.id]);
    });
  });

  it('他の利用者のメモ・ルーティンは、見えず、更新・削除・スキップもできない', async () => {
    const mine = (await send('POST', '/api/memos', { memoText: '卵\nパン' })).json();
    const routine = (
      await send('POST', '/api/routines', {
        routineName: '通院',
        startTime: '10:00',
        endTime: '11:00',
      })
    ).json();

    for (const [method, url, body] of [
      ['PUT', `/api/memos/${mine.id}`, { memoText: '書き換え', checkedLines: [0] }],
      ['DELETE', `/api/memos/${mine.id}`, undefined],
      ['PUT', `/api/routines/${routine.id}`, { routineName: '書き換え' }],
      ['PUT', `/api/routines/${routine.id}/skip`, { skipped: true }],
      ['DELETE', `/api/routines/${routine.id}`, undefined],
    ] as const) {
      const res = await send(method, url, body, OTHER);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
    }
    expect(await list('/api/memos', OTHER)).toEqual([]);
    expect(await list('/api/routines', OTHER)).toEqual([]);
    // 元の利用者のデータは変わっていない
    expect(await list('/api/memos')).toEqual([mine]);
    expect(await list('/api/routines')).toEqual([routine]);
  });
});
