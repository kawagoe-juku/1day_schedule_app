/**
 * カレンダー連携のトークンの暗号化（DB に置く値を作る・読む）。
 * AES-256-GCM のエンベロープ暗号：保存のたびに KMS からデータキーをもらい、手元でトークンを暗号化する。
 * DB に置くのは `v1.<暗号化されたデータキー>.<IV>.<暗号文>.<タグ>`（各部分は base64url）だけ。
 * - KMS の Encrypt で直接包まない（上限 4KB。Microsoft のトークンは超えることがある）
 * - AAD に「利用者・連携先」を入れる（暗号文を別の行へ写しても、復号できない）
 * - KMS の暗号化コンテキストは固定値だけ（CloudTrail に平文で残るので、利用者 ID を入れない）
 * 平文のトークン・データキーは、ログにもエラーにも出さない。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { z } from 'zod';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import { ExternalApiError } from './http.js';

const StoredTokens = z.object({
  refreshToken: z.string().min(1),
  accessToken: z.string().min(1),
  /** アクセストークンの期限（ISO 8601） */
  expiresAt: z.iso.datetime(),
});
export type StoredTokens = z.infer<typeof StoredTokens>;

export interface TokenCipher {
  encrypt(tokens: StoredTokens, aad: string): Promise<string>;
  /**
   * 復号できない（壊れている・書き換えられた・鍵が違う・AAD が違う）なら undefined。
   * KMS の一時的な失敗（タイムアウト・権限など）は例外。
   * signal が打ち切られたら、KMS への要求を中断する（例外になる）
   */
  decrypt(blob: string, aad: string, signal?: AbortSignal): Promise<StoredTokens | undefined>;
}

/** AAD：どの利用者の・どの連携先のトークンか */
export const tokenAad = (userId: string, provider: CalendarProvider) =>
  `calendar-token:${userId}:${provider}`;

/** KMS の呼び出し口（テストでは send を差し替える） */
export interface KmsClient {
  send(command: object, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
}

const VERSION = 'v1';
const ENCRYPTION_CONTEXT = { purpose: 'calendar-token' };
/** AES-GCM の IV・タグの長さ（バイト）。保存した値がこの長さでなければ、読めない値として扱う */
const IV_BYTES = 12;
const TAG_BYTES = 16;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/** データキーでトークンを暗号化し、保存する形にする */
function seal(key: Uint8Array, wrappedKey: Uint8Array, tokens: StoredTokens, aad: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES }).setAAD(
    Buffer.from(aad),
  );
  const body = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()]);
  return [VERSION, b64(wrappedKey), b64(iv), b64(body), b64(cipher.getAuthTag())].join('.');
}

/**
 * 保存した形を分ける。形・長さが違えば undefined（base64url として読めない部分は、空のバイト列になる）。
 * 版を増やすときは、AAD に版を入れる（いまは版が1つなので入れていない）
 */
function parse(blob: string) {
  const [version, wrappedKey, iv, body, tag, ...rest] = blob.split('.');
  if (version !== VERSION || !wrappedKey || !iv || !body || !tag || rest.length > 0) {
    return undefined;
  }
  const bytes = (part: string) => Buffer.from(part, 'base64url');
  const parts = {
    wrappedKey: bytes(wrappedKey),
    iv: bytes(iv),
    body: bytes(body),
    tag: bytes(tag),
  };
  // タグを短く切った値・長さの違う IV を、復号に渡さない
  return parts.iv.length === IV_BYTES &&
    parts.tag.length === TAG_BYTES &&
    parts.wrappedKey.length > 0 &&
    parts.body.length > 0
    ? parts
    : undefined;
}

/** データキーで復号する。タグが合わない（書き換え・AAD 違い・鍵違い）・形が違うなら undefined */
function open(
  key: Uint8Array,
  parts: NonNullable<ReturnType<typeof parse>>,
  aad: string,
): StoredTokens | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, parts.iv, { authTagLength: TAG_BYTES })
      .setAAD(Buffer.from(aad))
      .setAuthTag(parts.tag);
    const text = Buffer.concat([decipher.update(parts.body), decipher.final()]).toString('utf8');
    return StoredTokens.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export function createKmsTokenCipher(options: {
  /** KMS の鍵（ARN か ID） */
  keyId: string;
  region: string;
  client?: KmsClient;
}): TokenCipher {
  const client =
    options.client ??
    (() => {
      // コールバック・計画の生成を長く待たせないよう、時間の上限を付ける
      const kms = new KMSClient({
        region: options.region,
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 2000, requestTimeout: 3000 },
      });
      return {
        send: (command: object, sendOptions?: { abortSignal?: AbortSignal }) =>
          kms.send(command as DecryptCommand, sendOptions),
      };
    })();
  /** 呼び出して、失敗は ExternalApiError（502）にそろえる。SDK のエラー文（鍵の ARN を含む）は残さず、種類の名前だけにする */
  const call = async (operation: string, command: object, abortSignal?: AbortSignal) => {
    try {
      return (await client.send(command, abortSignal && { abortSignal })) as {
        Plaintext?: Uint8Array;
        CiphertextBlob?: Uint8Array;
      };
    } catch (error) {
      const { name, $metadata } = error as {
        name?: string;
        $metadata?: { httpStatusCode?: number };
      };
      throw new ExternalApiError(
        'kms',
        operation,
        $metadata?.httpStatusCode ? 'http' : 'network',
        $metadata?.httpStatusCode,
        undefined,
        name,
      );
    }
  };
  const base = { KeyId: options.keyId, EncryptionContext: ENCRYPTION_CONTEXT };
  return {
    async encrypt(tokens, aad) {
      const { Plaintext: key, CiphertextBlob: wrappedKey } = await call(
        'generateDataKey',
        new GenerateDataKeyCommand({ ...base, KeySpec: 'AES_256' }),
      );
      if (!key || !wrappedKey) {
        throw new ExternalApiError('kms', 'generateDataKey', 'invalid_response');
      }
      try {
        return seal(key, wrappedKey, tokens, aad);
      } finally {
        // 平文のデータキーは、使い終わったら残さない
        key.fill(0);
      }
    },
    async decrypt(blob, aad, signal) {
      const parts = parse(blob);
      if (!parts) return undefined;
      let key: Uint8Array | undefined;
      try {
        ({ Plaintext: key } = await call(
          'decrypt',
          new DecryptCommand({ ...base, CiphertextBlob: parts.wrappedKey }),
          signal,
        ));
      } catch (error) {
        // 暗号化されたデータキーが壊れている・この鍵のものでない → 読めない値として扱う（再連携で作り直される）
        if (
          error instanceof ExternalApiError &&
          ['InvalidCiphertextException', 'IncorrectKeyException'].includes(error.errorType ?? '')
        ) {
          return undefined;
        }
        throw error;
      }
      if (!key) return undefined;
      try {
        return open(key, parts, aad);
      } finally {
        key.fill(0);
      }
    },
  };
}

/**
 * モック・テスト用：手元の鍵（既定は起動ごとの乱数）で暗号化する。KMS は呼ばない。
 * サーバを再起動すると鍵が変わり、前の値は読めなくなる（「連携が切れました」になる）
 */
export function localTokenCipher(key: Uint8Array = randomBytes(32)): TokenCipher {
  return {
    encrypt: async (tokens, aad) => seal(key, Buffer.from('local'), tokens, aad),
    async decrypt(blob, aad) {
      const parts = parse(blob);
      return parts && open(key, parts, aad);
    },
  };
}
