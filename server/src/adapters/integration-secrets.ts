/**
 * カレンダー連携の秘密の値（Secrets Manager）。
 * - 利用者ごとのトークン：`<前半><userId>/<provider>`。DB には名前だけを置く
 * - OAuth クライアント（ID とシークレット）：手動で登録したものを、使うときに読む
 * 値（トークン・クライアントシークレット）は、ログにもエラーにも出さない。
 */
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { z } from 'zod';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import { ExternalApiError } from './http.js';

export const CALENDAR_PROVIDERS = ['google', 'outlook'] as const satisfies CalendarProvider[];

const StoredTokens = z.object({
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  /** アクセストークンの期限（ISO 8601） */
  expiresAt: z.iso.datetime(),
});
export type StoredTokens = z.infer<typeof StoredTokens>;

export interface IntegrationSecrets {
  /** シークレットの名前（DB を見ずに決まる。退会では DB を消したあとに使う） */
  name(userId: string, provider: CalendarProvider): string;
  /** 無ければ undefined */
  get(userId: string, provider: CalendarProvider): Promise<StoredTokens | undefined>;
  /** 無ければ作る（連携の開始だけが使う） */
  put(userId: string, provider: CalendarProvider, tokens: StoredTokens): Promise<void>;
  /** あるものを書き換える。無ければ作らずに失敗する（トークンの更新の書き戻し） */
  update(userId: string, provider: CalendarProvider, tokens: StoredTokens): Promise<void>;
  /** 無ければ何もしない */
  delete(userId: string, provider: CalendarProvider): Promise<void>;
  /** 利用者のトークンをすべて消す（無ければ何もしない） */
  deleteAll(userId: string): Promise<void>;
}

/** Secrets Manager の呼び出し口（テストでは send を差し替える） */
export interface SecretsClient {
  send(command: object): Promise<unknown>;
}

const NOT_FOUND = 'ResourceNotFoundException';
const createClient = (region: string): SecretsClient => {
  // 解除・退会・コールバックで長く待たせないよう、時間の上限を付ける
  const client = new SecretsManagerClient({
    region,
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 3000 },
  });
  return { send: (command) => client.send(command as GetSecretValueCommand) };
};

/**
 * 呼び出して、失敗は ExternalApiError（502）にそろえる。
 * SDK のエラー文にはシークレットの名前（利用者 ID を含む）が入るので、種類の名前だけを残す
 */
async function call(client: SecretsClient, operation: string, command: object): Promise<unknown> {
  try {
    return await client.send(command);
  } catch (error) {
    const { name, $metadata } = error as { name?: string; $metadata?: { httpStatusCode?: number } };
    throw new ExternalApiError(
      'secrets-manager',
      operation,
      $metadata?.httpStatusCode ? 'http' : 'network',
      $metadata?.httpStatusCode,
      undefined,
      name,
    );
  }
}
const isNotFound = (error: unknown) =>
  error instanceof ExternalApiError && error.errorType === NOT_FOUND;

/** シークレットの中身（JSON の文字列）を読む。無ければ undefined */
async function readSecret(client: SecretsClient, name: string): Promise<unknown> {
  try {
    const result = (await call(
      client,
      'getSecretValue',
      new GetSecretValueCommand({ SecretId: name }),
    )) as {
      SecretString?: string;
    };
    return JSON.parse(result.SecretString ?? 'null');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function createIntegrationSecrets(options: {
  /** 名前の前半（例：ai-schedule-app/dev/integration/） */
  prefix: string;
  region: string;
  client?: SecretsClient;
}): IntegrationSecrets {
  const client = options.client ?? createClient(options.region);
  const name = (userId: string, provider: CalendarProvider) =>
    `${options.prefix}${userId}/${provider}`;
  const secrets: IntegrationSecrets = {
    name,
    async get(userId, provider) {
      // 形が違うもの（壊れた値）は、無いのと同じに扱う（再連携で作り直される）
      return StoredTokens.safeParse(await readSecret(client, name(userId, provider))).data;
    },
    async put(userId, provider, tokens) {
      const value = { SecretString: JSON.stringify(tokens) };
      const SecretId = name(userId, provider);
      try {
        await call(client, 'putSecretValue', new PutSecretValueCommand({ SecretId, ...value }));
      } catch (error) {
        if (!isNotFound(error)) throw error;
        await call(client, 'createSecret', new CreateSecretCommand({ Name: SecretId, ...value }));
      }
    },
    async update(userId, provider, tokens) {
      await call(
        client,
        'putSecretValue',
        new PutSecretValueCommand({
          SecretId: name(userId, provider),
          SecretString: JSON.stringify(tokens),
        }),
      );
    },
    async delete(userId, provider) {
      try {
        // 復旧期間を置くと、その間は同じ名前で作れない（再連携できない）ので、すぐに消す
        await call(
          client,
          'deleteSecret',
          new DeleteSecretCommand({
            SecretId: name(userId, provider),
            ForceDeleteWithoutRecovery: true,
          }),
        );
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    },
    async deleteAll(userId) {
      await Promise.all(CALENDAR_PROVIDERS.map((provider) => secrets.delete(userId, provider)));
    },
  };
  return secrets;
}

/** メモリに置く代用（モックとテスト用。サーバを止めると消える） */
export function memoryIntegrationSecrets(prefix = 'mock/integration/'): IntegrationSecrets & {
  store: Map<string, StoredTokens>;
} {
  const store = new Map<string, StoredTokens>();
  const name = (userId: string, provider: CalendarProvider) => `${prefix}${userId}/${provider}`;
  return {
    store,
    name,
    get: async (userId, provider) => store.get(name(userId, provider)),
    async put(userId, provider, tokens) {
      store.set(name(userId, provider), tokens);
    },
    async update(userId, provider, tokens) {
      if (!store.has(name(userId, provider))) {
        throw new ExternalApiError('secrets-manager', 'putSecretValue', 'http', 400);
      }
      store.set(name(userId, provider), tokens);
    },
    async delete(userId, provider) {
      store.delete(name(userId, provider));
    },
    async deleteAll(userId) {
      for (const provider of CALENDAR_PROVIDERS) store.delete(name(userId, provider));
    },
  };
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

/** 読めなかったあと、次に読みにいくまでの時間 */
const OAUTH_CLIENT_RETRY_MS = 60_000;

/**
 * OAuth クライアントを Secrets Manager から読む関数を作る。
 * 読めたら再起動まで覚える。読めなければ（未登録・権限なし・形が違う）60 秒だけ「未設定」と覚える
 * （登録前でもサーバは動き、登録後は再デプロイなしで使える）。
 */
export function createOAuthClientLoader(options: {
  region: string;
  client?: SecretsClient;
  now?: () => number;
  /** 読めなかった理由（種類の名前だけ）を知らせる */
  onFailure?: (secretName: string, reason: string) => void;
}): (secretName: string, keys: { id: string; secret: string }) => Promise<OAuthClient | undefined> {
  const client = options.client ?? createClient(options.region);
  const now = options.now ?? Date.now;
  const loaded = new Map<string, OAuthClient>();
  const failedAt = new Map<string, number>();
  return async (secretName, keys) => {
    const known = loaded.get(secretName);
    if (known) return known;
    const failed = failedAt.get(secretName);
    if (failed !== undefined && now() - failed < OAUTH_CLIENT_RETRY_MS) return undefined;
    let reason = 'not_found';
    try {
      const value = await readSecret(client, secretName);
      if (value !== undefined) {
        const parsed = z
          .object({ [keys.id]: z.string().min(1), [keys.secret]: z.string().min(1) })
          .safeParse(value);
        if (parsed.success) {
          const found = {
            clientId: parsed.data[keys.id] as string,
            clientSecret: parsed.data[keys.secret] as string,
          };
          loaded.set(secretName, found);
          return found;
        }
        reason = 'invalid_shape';
      }
    } catch (error) {
      reason = (error instanceof ExternalApiError && error.errorType) || 'unavailable';
    }
    failedAt.set(secretName, now());
    options.onFailure?.(secretName, reason);
    return undefined;
  };
}
