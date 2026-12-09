/**
 * 日次の削除バッチ。作成から7日を過ぎたメモと、前日以前のカレンダー予定（calendar_event）を消す。
 * 使い方：npm run batch:cleanup（AWS 上では `node server/dist/batch/cleanup.js`）
 */
import { pathToFileURL } from 'node:url';
import { jstDate } from '../agent/time.js';
import { loadConfig } from '../config.js';
import { createDb, type DbConnection, type DbExecutor } from '../db/client.js';
import { repositories } from '../db/repositories/index.js';
import { MEMO_RETENTION_MS } from '../db/repositories/memo-repository.js';
import { toLoggableError } from '../logging.js';

/** 期限を過ぎたものを、利用者を問わず消す。消した件数を返す */
export async function runCleanup(db: DbExecutor, now: Date) {
  const { memos, calendarEvents } = repositories(db);
  return {
    deletedMemos: await memos.deleteCreatedBefore(new Date(now.getTime() - MEMO_RETENTION_MS)),
    // 今日（日本時間）より前の日付の予定
    deletedCalendarEvents: await calendarEvents.deleteBefore(jstDate(now)),
  };
}

// 直接実行されたときだけ動かす（テストからの import では動かさない）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // CloudWatch Logs で探せるよう、JSON 1行で出す。件数だけを出し、メモの本文などは出さない
  const log = (entry: Record<string, unknown>) =>
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  // server/.env があれば読み込む（AWS 上は ECS の環境変数・Secrets Manager を使う）
  try {
    process.loadEnvFile('.env');
  } catch {
    // .env がなければ何もしない
  }
  let connection: DbConnection | undefined;
  try {
    const config = loadConfig();
    if (!config.DATABASE_URL) throw new Error('DATABASE_URL が未設定です');
    connection = createDb(config.DATABASE_URL, { sslCaPath: config.DB_SSL_CA_PATH });
    const result = await runCleanup(connection.db, new Date());
    log({ level: 'info', msg: 'cleanup finished', ...result });
  } catch (error) {
    const loggable = toLoggableError(error);
    // pino を通さないので、Error は自分で展開する（JSON.stringify では {} になる）
    const detail =
      loggable.err instanceof Error
        ? {
            err: {
              type: loggable.err.name,
              message: loggable.err.message,
              stack: loggable.err.stack,
            },
          }
        : loggable;
    log({ level: 'error', msg: 'cleanup failed', ...detail });
    process.exitCode = 1;
  } finally {
    await connection?.close();
  }
}
