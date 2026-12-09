/**
 * 設定の API（プライバシー・ポイントプログラム・通知）。
 * どれも保存するだけ。通知は配信の仕組みが無いので、deliveryAvailable は常に false。
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { POINT_CHAINS, POINT_PROGRAM_NAMES } from '../agent/point-chains.js';
import type { DbExecutor } from '../db/client.js';
import { repositories } from '../db/repositories/index.js';
import type { PointProgramCode } from '../db/repositories/point-program-repository.js';
import type { User } from '../db/repositories/user-repository.js';
import { unauthorized } from '../errors.js';
import { parseInput } from '../validation.js';
import type { RecordRouteOptions } from './memos.js';

/** 画面に出す順 */
const PROGRAM_CODES = Object.keys(POINT_PROGRAM_NAMES) as [PointProgramCode, ...PointProgramCode[]];

const PrivacySettings = z.strictObject({
  memoUsageConsent: z.boolean(),
  locationUsageConsent: z.boolean(),
  calendarUsageConsent: z.boolean(),
});
const PointProgramUpdate = z.strictObject({
  enabledProgramCodes: z
    .array(z.enum(PROGRAM_CODES))
    .refine((codes) => new Set(codes).size === codes.length, {
      message: '同じプログラムを重ねて指定できません',
    }),
});
const NotificationSettingsUpdate = z.strictObject({ notificationEnabled: z.boolean() });

const toPrivacy = (row: User) => ({
  memoUsageConsent: row.memoUsageConsent,
  locationUsageConsent: row.locationUsageConsent,
  calendarUsageConsent: row.calendarUsageConsent,
});
const toNotification = (row: User) => ({
  notificationEnabled: row.notificationEnabled,
  deliveryAvailable: false,
});

/** 6種類を決まった順で返す。保存した行が無いものは無効 */
async function listPrograms(db: DbExecutor, userId: string) {
  const rows = await repositories(db).pointPrograms.listByUser(userId);
  const enabled = new Set(rows.filter((row) => row.isEnabled).map((row) => row.programCode));
  return {
    items: PROGRAM_CODES.map((code) => ({
      programCode: code,
      programName: POINT_PROGRAM_NAMES[code],
      storeChains: POINT_CHAINS[code],
      isEnabled: enabled.has(code),
    })),
  };
}

export async function settingsRoutes(
  app: FastifyInstance,
  opts: RecordRouteOptions,
): Promise<void> {
  const db = () => {
    if (!opts.db) throw new Error('設定の API に必要な設定（DATABASE_URL）がありません');
    return opts.db;
  };
  /** 利用者の行（無ければ既定値で作る）に values を保存して返す */
  const save = async (userId: string, values: Partial<User>) => {
    const users = repositories(db()).users;
    const row = await users.ensure(userId);
    return (await users.update(userId, values)) ?? row;
  };

  app.get('/api/privacy-settings', async (request) => {
    if (!request.user) throw unauthorized();
    return toPrivacy(await repositories(db()).users.ensure(request.user.sub));
  });

  app.put('/api/privacy-settings', async (request) => {
    if (!request.user) throw unauthorized();
    const body = parseInput(PrivacySettings, request.body);
    return toPrivacy(await save(request.user.sub, body));
  });

  app.get('/api/point-programs', async (request) => {
    if (!request.user) throw unauthorized();
    return listPrograms(db(), request.user.sub);
  });

  app.put('/api/point-programs', async (request) => {
    if (!request.user) throw unauthorized();
    const userId = request.user.sub;
    const { enabledProgramCodes } = parseInput(PointProgramUpdate, request.body);
    // 6種類をまとめて保存する（途中で失敗したら、どれも変えない）
    return db().transaction(async (tx) => {
      const repos = repositories(tx);
      await repos.users.ensure(userId);
      for (const code of PROGRAM_CODES) {
        await repos.pointPrograms.set(userId, code, enabledProgramCodes.includes(code));
      }
      return listPrograms(tx, userId);
    });
  });

  app.get('/api/notification-settings', async (request) => {
    if (!request.user) throw unauthorized();
    return toNotification(await repositories(db()).users.ensure(request.user.sub));
  });

  app.put('/api/notification-settings', async (request) => {
    if (!request.user) throw unauthorized();
    const body = parseInput(NotificationSettingsUpdate, request.body);
    return toNotification(await save(request.user.sub, body));
  });
}
