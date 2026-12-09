import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { CognitoTokenRejectedError } from '../../src/adapters/cognito.js';
import { ExternalApiError } from '../../src/adapters/http.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AUTH, TEST_USER_ID, fakeCognito, fakeVerifier } from '../helpers/route-app.js';

const config = loadConfig({ NODE_ENV: 'test' });

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** DB なしで動かす */
async function setup() {
  const cognito = fakeCognito();
  app = await buildApp({ config, verifier: fakeVerifier, cognito: cognito.client, logger: false });
  const send = (method: 'POST' | 'DELETE', url: string, headers: Record<string, string> = AUTH) =>
    app!.inject({ method, url, headers });
  return { cognito, send };
}

describe('アカウントの API', () => {
  it('認証が無ければ 401', async () => {
    const { send, cognito } = await setup();
    expect((await send('POST', '/api/account/logout-all', {})).statusCode).toBe(401);
    expect((await send('DELETE', '/api/account', {})).statusCode).toBe(401);
    expect(cognito.actions).toEqual([]);
  });

  it('全端末ログアウト：本人のアクセストークンで GlobalSignOut を1回呼び、204 を返す（IT-142）', async () => {
    const { send, cognito } = await setup();
    const res = await send('POST', '/api/account/logout-all');
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');
    expect(cognito.actions).toEqual([`globalSignOut:${TEST_USER_ID}:token-${TEST_USER_ID}`]);
  });

  it('全端末ログアウト：トークンが失効済みなら 401、Cognito の障害なら 502', async () => {
    const { send, cognito } = await setup();
    cognito.state.failWith = new CognitoTokenRejectedError();
    expect((await send('POST', '/api/account/logout-all')).statusCode).toBe(401);
    cognito.state.failWith = new ExternalApiError('cognito', 'global_sign_out', 'timeout');
    expect((await send('POST', '/api/account/logout-all')).statusCode).toBe(502);
  });

  it('退会：DB が未設定なら 500 で、Cognito の利用者は消さない', async () => {
    const { send, cognito } = await setup();
    expect((await send('DELETE', '/api/account')).statusCode).toBe(500);
    expect(cognito.actions).toEqual([]);
  });
});
