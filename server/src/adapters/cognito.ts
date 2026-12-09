/**
 * Cognito の利用者を、本人のアクセストークンで操作するクライアント（メールアドレスの取得・全端末ログアウト・削除）。
 * メールアドレスは DB に持たず（DB 定義の判断事項 D3）、API が受け取るアクセストークンにも
 * 含まれないため、必要なときに Cognito の GetUser で取得する。
 * どれも利用者本人のアクセストークンで呼ぶ API で、AWS の認証情報（IAM）は要らない。
 */
import { z } from 'zod';
import { ExternalApiError, requestJson, type HttpOptions } from './http.js';

const SERVICE = 'cognito';
/** 取得したメールアドレスを覚えておく時間。メールアドレスの変更は、この時間だけ遅れて反映される */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** 覚えておく人数の上限。超えたら全部捨てる（メモリを使い続けないため） */
const CACHE_MAX_ENTRIES = 10_000;

export interface CognitoUserClientOptions extends HttpOptions {
  /** User Pool の ID（例：ap-northeast-1_xxxxxxxxx）。先頭がリージョン */
  userPoolId: string;
  /** テスト用。現在時刻（ミリ秒） */
  now?: () => number;
}

/**
 * Cognito がアクセストークンを受け付けなかった（全端末ログアウト・退会などで失効している）。
 * 署名と期限が正しいトークンでも起こるので、API は 401 として返し、画面に再ログインさせる。
 */
export class CognitoTokenRejectedError extends Error {
  constructor(
    /** Cognito のエラーの種類（例：UserNotFoundException） */
    readonly errorType?: string,
  ) {
    super('Cognito がアクセストークンを受け付けませんでした');
    this.name = 'CognitoTokenRejectedError';
  }
}

/** トークンの失効・利用者の削除を表す、Cognito のエラーの種類 */
const TOKEN_REJECTED_TYPES = new Set([
  'NotAuthorizedException',
  'UserNotFoundException',
  'PasswordResetRequiredException',
  'UserNotConfirmedException',
]);

export interface CognitoUserClient {
  /**
   * 利用者のメールアドレスを返す。
   * userId（JWT の sub）は覚えておくためのキーで、Cognito への問い合わせにはアクセストークンを使う。
   * トークンが失効していれば CognitoTokenRejectedError を投げる。
   */
  getEmail(userId: string, accessToken: string): Promise<string>;
  /**
   * アクセストークンが、いま Cognito に通るかを確かめる（覚えた結果は使わない）。
   * 失効していれば CognitoTokenRejectedError。利用者がすでに削除されていれば、何もせず通す（退会のやり直し）。
   */
  checkToken(userId: string, accessToken: string): Promise<void>;
  /** すべての端末のトークンを失効させる（GlobalSignOut）。トークンが失効していれば CognitoTokenRejectedError */
  globalSignOut(userId: string, accessToken: string): Promise<void>;
  /**
   * 利用者を削除する（DeleteUser）。すでに削除されていれば、何もせず成功にする（退会のやり直し）。
   * トークンが失効していれば CognitoTokenRejectedError（利用者は残っているので、ログインし直してやり直す）。
   */
  deleteUser(userId: string, accessToken: string): Promise<void>;
}

/** 「利用者がすでに削除されている」だけは、失敗にしない（退会のやり直しで起こる） */
const ignoreGone = (error: unknown) => {
  const gone =
    error instanceof CognitoTokenRejectedError && error.errorType === 'UserNotFoundException';
  if (!gone) throw error;
};

const GetUserResponse = z.object({
  UserAttributes: z.array(z.object({ Name: z.string(), Value: z.string() })),
});

export function createCognitoUserClient(options: CognitoUserClientOptions): CognitoUserClient {
  const { userPoolId, now = Date.now, ...http } = options;
  const region = userPoolId.split('_')[0];
  const url = `https://cognito-idp.${region}.amazonaws.com/`;
  const cache = new Map<string, { email: string; expiresAt: number }>();

  /** 本人のアクセストークンで Cognito の操作を1つ呼ぶ */
  const call = <T>(
    operation: string,
    target: string,
    userId: string,
    accessToken: string,
    schema: z.ZodType<T>,
  ) =>
    requestJson(
      {
        service: SERVICE,
        operation,
        method: 'POST',
        url,
        headers: {
          'content-type': 'application/x-amz-json-1.1',
          'x-amz-target': `AWSCognitoIdentityProviderService.${target}`,
        },
        body: { AccessToken: accessToken },
        schema,
      },
      http,
    ).catch((error: unknown) => {
      if (error instanceof ExternalApiError && TOKEN_REJECTED_TYPES.has(error.errorType ?? '')) {
        // 覚えていたメールアドレスも捨てる（失効後に古い結果を返さない）
        cache.delete(userId);
        throw new CognitoTokenRejectedError(error.errorType);
      }
      throw error;
    });

  return {
    async getEmail(userId, accessToken) {
      const cached = cache.get(userId);
      if (cached && cached.expiresAt > now()) return cached.email;

      const res = await call('get_user', 'GetUser', userId, accessToken, GetUserResponse);
      const email = res.UserAttributes.find((a) => a.Name === 'email')?.Value;
      if (!email) {
        // メールアドレスでサインアップする設定なので、通常は必ずある
        throw new Error('Cognito の利用者にメールアドレスがありません');
      }
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      cache.set(userId, { email, expiresAt: now() + CACHE_TTL_MS });
      return email;
    },

    async globalSignOut(userId, accessToken) {
      await call('global_sign_out', 'GlobalSignOut', userId, accessToken, z.unknown());
      cache.delete(userId);
    },

    async deleteUser(userId, accessToken) {
      await call('delete_user', 'DeleteUser', userId, accessToken, z.unknown()).catch(ignoreGone);
      cache.delete(userId);
    },

    async checkToken(userId, accessToken) {
      await call('get_user', 'GetUser', userId, accessToken, z.unknown()).catch(ignoreGone);
    },
  };
}
