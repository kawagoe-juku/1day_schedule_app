/** アカウントの API（全端末ログアウト・退会） */
import type { FastifyInstance } from 'fastify';
import type { CognitoUserClient } from '../adapters/cognito.js';
import { ExternalApiError } from '../adapters/http.js';
import { tokenAad } from '../adapters/token-cipher.js';
import type { CalendarDeps } from '../calendar-sync.js';
import type { Db } from '../db/client.js';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import { repositories } from '../db/repositories/index.js';
import { unauthorized } from '../errors.js';

export interface AccountRouteOptions {
  /** DB が未設定の環境では undefined（退会は 500 を返す） */
  db?: Db;
  /** Cognito が未設定の環境では undefined（そもそも認証を通らない） */
  cognito?: CognitoUserClient;
  /** カレンダー連携に使うもの。連携が使えない環境では undefined（取り消す許可が無い） */
  calendar?: Pick<CalendarDeps, 'cipher' | 'provider'>;
}

/** 退会のとき、連携先での許可の取り消しを待つ時間の上限（全体で） */
const REVOKE_TIMEOUT_MS = 3000;

export async function accountRoutes(
  app: FastifyInstance,
  opts: AccountRouteOptions,
): Promise<void> {
  const cognito = () => {
    if (!opts.cognito) throw new Error('アカウントの API に必要な設定（COGNITO_*）がありません');
    return opts.cognito;
  };

  app.post('/api/account/logout-all', async (request, reply) => {
    if (!request.user || !request.accessToken) throw unauthorized();
    await cognito().globalSignOut(request.user.sub, request.accessToken);
    return reply.code(204).send();
  });

  /**
   * 退会。トークンの確認 → 連携先での許可の取り消し → DB（単一トランザクション）→ Cognito の順。
   * トークンが失効していれば（全端末ログアウトの後など）、何も消さず・取り消さずに 401 を返す
   * （DB だけ消えて、Cognito の利用者が残るのを防ぐ）。
   * 取り消し（取り消しの API がある Google だけ）は、失敗しても・時間がかかっても退会を続ける
   * （トークンは DB の削除で必ず消える）。DB で失敗すれば何も消えない。その後で失敗したら、エラーを返す
   * （利用者はまだログインできるので、もう一度退会すれば残りが消える。DB は空振りになる）。
   */
  app.delete('/api/account', async (request, reply) => {
    if (!request.user || !request.accessToken) throw unauthorized();
    const { sub: userId } = request.user;
    const accessToken = request.accessToken;
    const { db } = opts;
    if (!db) throw new Error('アカウントの API に必要な設定（DATABASE_URL）がありません');
    const client = cognito();

    const steps = {
      token: () => client.checkToken(userId, accessToken),
      // トークンを消す前に、連携先での許可を取り消す
      revoke: async () => {
        const { calendar } = opts;
        if (!calendar) return;
        const rows = await repositories(db).calendarIntegrations.listByUser(userId);
        const revoking = Promise.all(
          rows.map(async (row) => {
            const provider = row.provider as CalendarProvider;
            try {
              const provided = await calendar.provider(provider);
              if (!provided?.revoke) return;
              const tokens = await calendar.cipher.decrypt(
                row.tokenCiphertext,
                tokenAad(userId, provider),
              );
              // 読めない値（壊れている・鍵が違う）は飛ばす
              if (tokens) await provided.revoke(tokens.refreshToken);
            } catch (error) {
              // 外部 API の失敗の文は「どの呼び出しが・どの種類で」だけ（http.ts）。ほかは種類の名前だけを残す
              const reason =
                error instanceof ExternalApiError
                  ? error.message
                  : error instanceof Error
                    ? error.name
                    : 'failed';
              request.log.warn({ provider, reason }, 'calendar token revoke failed');
            }
          }),
        );
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          revoking.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), REVOKE_TIMEOUT_MS);
          }),
        ]);
        clearTimeout(timer);
        if (timedOut) request.log.warn({ reason: 'timeout' }, 'calendar token revoke failed');
      },
      // 関連データ（カレンダー連携のトークンを含む）は、外部キーの CASCADE で消える
      db: () => db.transaction((tx) => repositories(tx).users.delete(userId)),
      cognito: () => client.deleteUser(userId, accessToken),
    };
    for (const [step, run] of Object.entries(steps)) {
      try {
        await run();
      } catch (error) {
        // どの段で止まったかだけを残す（原因は、共通のエラー処理がログに出す）
        request.log.warn({ step }, 'account deletion incomplete');
        throw error;
      }
    }
    return reply.code(204).send();
  });
}
