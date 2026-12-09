/**
 * カレンダー連携の OAuth クライアント（ID とシークレット）。手動で Secrets Manager に登録したものを、使うときに読む。
 * 値（クライアントシークレット）は、ログにもエラーにも出さない。
 * 利用者ごとのトークンは、ここではなく DB に暗号化して置く（token-cipher.ts）。
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { z } from 'zod';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import { ExternalApiError } from './http.js';

export const CALENDAR_PROVIDERS = ['google', 'outlook'] as const satisfies CalendarProvider[];

/** Secrets Manager の呼び出し口（テストでは send を差し替える） */
export interface SecretsClient {
  send(command: object): Promise<unknown>;
}

const NOT_FOUND = 'ResourceNotFoundException';
const createClient = (region: string): SecretsClient => {
  // 連携の開始・計画の生成を長く待たせないよう、時間の上限を付ける
  const client = new SecretsManagerClient({
    region,
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 2000, requestTimeout: 3000 },
  });
  return { send: (command) => client.send(command as GetSecretValueCommand) };
};

/**
 * 呼び出して、失敗は ExternalApiError（502）にそろえる。
 * SDK のエラー文（シークレットの名前を含む）は残さず、種類の名前だけにする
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
