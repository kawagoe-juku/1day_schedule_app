/** ルーティンの API（/api/routines） */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { jstDate, toIso } from '../agent/time.js';
import { repositories } from '../db/repositories/index.js';
import type { Routine } from '../db/repositories/routine-repository.js';
import { notFound, unauthorized } from '../errors.js';
import { parseInput, text } from '../validation.js';
import { recordId, type RecordRouteOptions } from './memos.js';

const RoutineId = z.object({ routineId: recordId });

const HH_MM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const timeOfDay = () =>
  z.string().refine((value) => HH_MM.test(value), {
    message: 'HH:mm（24時間制）で入力してください',
  });
/** 名称・場所。文字数は、DB（varchar(255)）と同じく符号位置で数える（絵文字1つが1文字） */
const name = () =>
  text()
    .trim()
    .refine((value) => [...value].length <= 255, { message: '255文字以内で入力してください' });
/** API 仕様（openapi.yaml）の RoutineInput。時刻は、両方あるか両方無いか。開始は終了より前 */
const RoutineInput = z
  .strictObject({
    routineName: name().min(1),
    locationName: name().optional(),
    startTime: timeOfDay().optional(),
    endTime: timeOfDay().optional(),
  })
  .superRefine(({ startTime, endTime }, ctx) => {
    if ((startTime === undefined) !== (endTime === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [startTime === undefined ? 'startTime' : 'endTime'],
        message: '開始時刻と終了時刻は、両方入力するか、両方空にしてください',
      });
    } else if (
      startTime !== undefined &&
      endTime !== undefined &&
      HH_MM.test(startTime) &&
      HH_MM.test(endTime) &&
      startTime >= endTime
    ) {
      // 形式の誤りは、上の確かめが知らせる
      ctx.addIssue({
        code: 'custom',
        path: ['endTime'],
        message: '終了時刻は開始時刻より後にしてください',
      });
    }
  });
const SkipRequest = z.strictObject({ skipped: z.boolean() });

/** DB の行を、API 仕様の Routine にする。時刻は DB の HH:mm:ss を HH:mm に切る */
const toRoutine = (row: Routine, today: string) => ({
  id: row.id,
  routineName: row.routineName,
  locationName: row.locationName,
  startTime: row.startTime?.slice(0, 5) ?? null,
  endTime: row.endTime?.slice(0, 5) ?? null,
  skippedToday: row.skippedDate === today,
  createdAt: toIso(row.createdAt),
  updatedAt: toIso(row.updatedAt),
});

export async function routineRoutes(app: FastifyInstance, opts: RecordRouteOptions): Promise<void> {
  /** 今日（日本時間）の日付 */
  const today = () => jstDate(opts.now?.() ?? new Date());
  const repos = () => {
    if (!opts.db) throw new Error('ルーティンの API に必要な設定（DATABASE_URL）がありません');
    return repositories(opts.db);
  };
  /** 入力を、保存する値にする。省いた場所・時刻は未設定（null）になる */
  const toValues = (body: z.infer<typeof RoutineInput>) => ({
    routineName: body.routineName,
    locationName: body.locationName || null,
    startTime: body.startTime ?? null,
    endTime: body.endTime ?? null,
  });

  app.get('/api/routines', async (request) => {
    if (!request.user) throw unauthorized();
    const rows = await repos().routines.listByUser(request.user.sub);
    return { items: rows.map((row) => toRoutine(row, today())) };
  });

  app.post('/api/routines', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const body = parseInput(RoutineInput, request.body);
    const { users, routines } = repos();
    // 利用者の行（外部キー）が無ければ作る
    await users.ensure(request.user.sub);
    const row = await routines.create({ userId: request.user.sub, ...toValues(body) });
    return reply.code(201).send(toRoutine(row, today()));
  });

  // 全体を置き換える。スキップの状態は変えない
  app.put('/api/routines/:routineId', async (request) => {
    if (!request.user) throw unauthorized();
    const { routineId } = parseInput(RoutineId, request.params);
    const body = parseInput(RoutineInput, request.body);
    const row = await repos().routines.update(request.user.sub, routineId, toValues(body));
    if (!row) throw notFound();
    return toRoutine(row, today());
  });

  app.delete('/api/routines/:routineId', async (request, reply) => {
    if (!request.user) throw unauthorized();
    const { routineId } = parseInput(RoutineId, request.params);
    if (!(await repos().routines.delete(request.user.sub, routineId))) throw notFound();
    return reply.code(204).send();
  });

  // 単発スキップ：押した日（日本時間の今日）だけ。翌日は、日付が変わるので自動で戻る
  app.put('/api/routines/:routineId/skip', async (request) => {
    if (!request.user) throw unauthorized();
    const { routineId } = parseInput(RoutineId, request.params);
    const { skipped } = parseInput(SkipRequest, request.body);
    const row = await repos().routines.update(request.user.sub, routineId, {
      skippedDate: skipped ? today() : null,
    });
    if (!row) throw notFound();
    return toRoutine(row, today());
  });
}
