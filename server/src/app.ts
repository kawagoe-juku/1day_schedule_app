import { randomUUID } from 'node:crypto';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import { createCognitoVerifier, registerAuth, type TokenVerifier } from './auth.js';
import type { Config } from './config.js';
import type { DbChecker } from './db/client.js';
import { ExternalApiError } from './adapters/http.js';
import {
  AppError,
  errorBody,
  externalServiceError,
  unauthorized,
  type ErrorCode,
} from './errors.js';
import { CognitoTokenRejectedError, type CognitoUserClient } from './adapters/cognito.js';
import type { ExternalClients } from './adapters/index.js';
import { geoRoutes } from './routes/geo.js';
import { toLoggableError } from './logging.js';
import { RateLimitedError } from './rate-limit.js';

export { toLoggableError };
import { syncedCalendar, type CalendarDeps } from './calendar-sync.js';
import { accountRoutes } from './routes/account.js';
import { healthRoutes } from './routes/health.js';
import { integrationRoutes } from './routes/integrations.js';
import { memoRoutes, type RecordRouteOptions } from './routes/memos.js';
import { planRoutes, type PlanRouteOptions } from './routes/plans.js';
import { profileRoutes, type ProfileStore } from './routes/profile.js';
import { routineRoutes } from './routes/routines.js';
import { sessionRoutes } from './routes/session.js';
import { settingsRoutes } from './routes/settings.js';
import { speechRoutes } from './routes/speech.js';

/** クライアント指定の x-request-id は、ログ・応答ヘッダーに安全な形式のみ受け付ける */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

const VALIDATION_ERROR = {
  code: 'VALIDATION_ERROR',
  message: '入力内容を確認してください',
} as const;
const NOT_FOUND = { code: 'NOT_FOUND', message: '対象が見つかりません' } as const;
/**
 * Fastify が投げる 4xx（不正JSON・サイズ超過・Content-Type 不一致等）を共通形式に変換する。
 * ここにない 4xx は VALIDATION_ERROR にする
 */
const CLIENT_ERRORS: Record<number, { code: ErrorCode; message: string }> = {
  401: { code: 'UNAUTHORIZED', message: '認証が必要です' },
  403: { code: 'FORBIDDEN', message: 'この操作は許可されていません' },
  404: NOT_FOUND,
  409: { code: 'CONFLICT', message: '現在の状態では実行できません' },
  429: { code: 'RATE_LIMITED', message: 'しばらく時間をおいて再度お試しください' },
};

/** Ajv の instancePath（例 "/stations/0"）と missingProperty を "stations.0.name" 形式にそろえる */
function toField(instancePath: string, params: Record<string, unknown> | undefined): string {
  const path = instancePath.replace(/^\//, '').replace(/\//g, '.');
  const missing = params?.missingProperty;
  if (typeof missing === 'string') return path ? `${path}.${missing}` : missing;
  return path;
}

/**
 * ログの設定。要求ログの URL はパスだけにする（住所サジェストの q、OAuth の code・state などを残さない）。
 * 認証情報も出さない（既定の要求ログはヘッダーを出さないが、出力項目を増やしたときの保険）。
 */
export const loggerOptions = (level: string) => ({
  level,
  redact: ['req.headers.authorization', 'req.headers.cookie'],
  serializers: {
    req: (req: { method: string; url: string }) => ({
      method: req.method,
      url: req.url.split('?')[0],
    }),
  },
});

export interface BuildAppOptions {
  config: Config;
  db?: DbChecker;
  /** テスト用。指定しない場合は config の Cognito の設定から作る */
  verifier?: TokenVerifier;
  /** プロファイルの保存先（userRepository）。DB が未設定なら渡さない */
  users?: ProfileStore;
  /** 外部 API クライアント（Google Maps・乗換案内）。キーが未設定のものは undefined */
  external?: ExternalClients;
  /** Cognito から利用者の情報を取得するクライアント。Cognito が未設定なら渡さない */
  cognito?: CognitoUserClient;
  /** 計画の API（/agent/plans）が使うもの。DB・AI・Google Maps が未設定なら、計画の API は 500 を返す */
  plans?: PlanRouteOptions;
  /** メモ・ルーティン・設定の API が使うもの。DB が未設定なら、500 を返す */
  records?: RecordRouteOptions;
  /**
   * カレンダー連携に使うもの（トークンの保管先・連携先）。連携が使えない環境では渡さない
   * （「連携する」は 501、計画は保存済みの予定を読むだけ、退会では消すシークレットが無い）
   */
  integrations?: CalendarDeps;
  logger?: FastifyServerOptions['logger'];
}

export async function buildApp({
  config,
  db,
  verifier,
  users,
  external = {},
  cognito,
  plans = {},
  records = {},
  integrations,
  logger,
}: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger ?? loggerOptions(config.LOG_LEVEL),
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
    },
  });

  if (config.NODE_ENV === 'development') {
    // 手元の画面の開発サーバ（flutter run の転送）は、本文の無い DELETE も「本文あり・種類なし」
    // （Transfer-Encoding: chunked）で送ってくる。415 にならないよう、知らない種類は本文なしとして受け付ける
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, _body, done) =>
      done(null, undefined),
    );
  }

  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  // Fastify 5 では error が unknown になるため、型引数で FastifyError を指定する
  app.setErrorHandler<FastifyError | AppError | ExternalApiError>((thrown, request, reply) => {
    let error = thrown;
    if (error instanceof ExternalApiError) {
      // どの外部 API がどう失敗したかはログだけに残し、利用者には共通の文言を返す
      request.log.warn(
        {
          service: error.service,
          operation: error.operation,
          kind: error.kind,
          status: error.status,
          detail: error.message,
        },
        'external api failed',
      );
      error = externalServiceError();
    }
    if (error instanceof CognitoTokenRejectedError) {
      request.log.info({ reason: 'token rejected by cognito' }, 'unauthorized');
      error = unauthorized();
    }
    if (error instanceof RateLimitedError) {
      void reply.header('retry-after', error.retryAfterSeconds);
    }
    if (error instanceof AppError) {
      return reply
        .code(error.statusCode)
        .send(errorBody(error.code, error.message, request.id, error.details));
    }
    if ('validation' in error && error.validation) {
      const details = error.validation.map((v) => ({
        field: toField(v.instancePath, v.params),
        message: v.message ?? '不正な値です',
      }));
      return reply
        .code(400)
        .send(errorBody(VALIDATION_ERROR.code, VALIDATION_ERROR.message, request.id, details));
    }
    const status = error.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      const { code, message } = CLIENT_ERRORS[status] ?? VALIDATION_ERROR;
      request.log.info({ statusCode: status, code: error.code }, 'client error');
      return reply.code(status).send(errorBody(code, message, request.id));
    }
    request.log.error(toLoggableError(error), 'unhandled error');
    return reply
      .code(500)
      .send(
        errorBody(
          'INTERNAL_ERROR',
          'エラーが発生しました。時間をおいて再度お試しください',
          request.id,
        ),
      );
  });

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).send(errorBody(NOT_FOUND.code, NOT_FOUND.message, request.id)),
  );

  registerAuth(
    app,
    verifier ??
      (config.COGNITO_USER_POOL_ID && config.COGNITO_WEB_CLIENT_ID
        ? createCognitoVerifier(config.COGNITO_USER_POOL_ID, config.COGNITO_WEB_CLIENT_ID)
        : undefined),
  );

  // /api（APIサービス）と /agent（AI連携基盤）のルートを登録する（認証は registerAuth が既定で掛ける）
  await app.register(healthRoutes, {
    version: config.APP_VERSION,
    db,
    cognito:
      config.COGNITO_USER_POOL_ID && config.COGNITO_WEB_CLIENT_ID
        ? { userPoolId: config.COGNITO_USER_POOL_ID, webClientId: config.COGNITO_WEB_CLIENT_ID }
        : undefined,
    // モックのときは、画面に Google の実物の地図を読み込ませない（簡易地図になる）
    googleMapsBrowserKey: config.MOCK_EXTERNAL ? undefined : config.GOOGLE_MAPS_BROWSER_KEY,
  });
  await app.register(sessionRoutes);
  await app.register(profileRoutes, { users, cognito, googleMaps: external.googleMaps });
  await app.register(geoRoutes, { googleMaps: external.googleMaps, navitime: external.navitime });
  await app.register(planRoutes, {
    ...plans,
    // 連携が使えるなら、計画を作るたびに連携先から予定を取り直す
    calendar: plans.calendar ?? (integrations && syncedCalendar(integrations)),
  });
  await app.register(memoRoutes, records);
  await app.register(routineRoutes, records);
  await app.register(settingsRoutes, records);
  await app.register(accountRoutes, {
    db: records.db,
    cognito,
    secrets: integrations?.secrets,
  });
  await app.register(integrationRoutes, {
    db: records.db,
    calendar: integrations,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    now: records.now,
  });
  await app.register(speechRoutes, { config });

  return app;
}
