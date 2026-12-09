import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AUTH, fakeVerifier } from '../helpers/route-app.js';

/** DB も連携の設定も無い環境（手元の最小構成）。DB を使う確認は test/db/integration-routes.test.ts */
describe('カレンダー連携の API（連携が使えない環境）', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  const call = async (
    method: 'GET' | 'POST' | 'DELETE',
    url: string,
    headers: Record<string, string> = AUTH,
  ) => {
    app ??= await buildApp({
      config: loadConfig({ NODE_ENV: 'test' }),
      verifier: fakeVerifier,
      logger: false,
    });
    return app.inject({ method, url, headers });
  };

  it('一覧は未連携の2件、予定は空を返す', async () => {
    expect((await call('GET', '/api/integrations')).json().items).toEqual([
      { provider: 'google', status: 'not_connected', connectedAt: null, lastSyncedAt: null },
      { provider: 'outlook', status: 'not_connected', connectedAt: null, lastSyncedAt: null },
    ]);
    expect((await call('GET', '/api/calendar/events')).json()).toEqual({ items: [] });
  });

  it('「連携する」は 501、解除は 204（消すものが無い）', async () => {
    const started = await call('POST', '/api/integrations/google');
    expect(started.statusCode).toBe(501);
    expect(started.json().error.code).toBe('FEATURE_DISABLED');
    expect((await call('DELETE', '/api/integrations/outlook')).statusCode).toBe(204);
  });

  it('コールバックは認証なしで通り、設定画面へ error で戻す', async () => {
    const response = await call('GET', '/api/integrations/google/callback?code=c&state=s', {});
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('http://localhost:8080/settings?integration=error');
  });

  it('知らないプロバイダーは 400、認証なしは 401', async () => {
    expect((await call('POST', '/api/integrations/yahoo')).statusCode).toBe(400);
    expect((await call('GET', '/api/integrations', {})).statusCode).toBe(401);
  });
});
