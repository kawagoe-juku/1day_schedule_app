/** アカウントの API（全端末ログアウト・退会） */
import type { FastifyInstance } from 'fastify';
import type { CognitoUserClient } from '../adapters/cognito.js';
import type { IntegrationSecrets } from '../adapters/integration-secrets.js';
import type { Db } from '../db/client.js';
import { repositories } from '../db/repositories/index.js';
import { unauthorized } from '../errors.js';

export interface AccountRouteOptions {
  /** DB が未設定の環境では undefined（退会は 500 を返す） */
  db?: Db;
  /** Cognito が未設定の環境では undefined（そもそも認証を通らない） */
  cognito?: CognitoUserClient;
  /** カレンダー連携のトークンの保管先。連携が使えない環境では undefined（消すものが無い） */
  secrets?: Pick<IntegrationSecrets, 'delete'>;
}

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
   * 退会。トークンの確認 → シークレット → DB（単一トランザクション）→ Cognito の順。
   * トークンが失効していれば（全端末ログアウトの後など）、何も消さずに 401 を返す
   * （DB だけ消えて、Cognito の利用者が残るのを防ぐ）。
   * シークレットの名前は DB の連携の行にあるので、DB より先に消す。途中で失敗したらエラーを返す
   * （利用者はまだログインできるので、もう一度退会すれば残りが消える。済んだ段は空振りになる）。
   * シークレットだけ消えて DB が残った場合、カレンダー連携は「連携が切れました」になる。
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
      // 保存先の名前は連携の行にあるので、DB を消す前に消す（途中で失敗しても、行が残っていればやり直せる）
      secrets: async () => {
        const { secrets } = opts;
        if (!secrets) return;
        const rows = await repositories(db).calendarIntegrations.listByUser(userId);
        await Promise.all(rows.map((row) => secrets.delete(row.secretName)));
      },
      // 関連データは、外部キーの CASCADE で消える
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
