import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AUTH, fakeVerifier } from '../helpers/route-app.js';

const config = loadConfig({ NODE_ENV: 'test' });

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** DB なしで動かす（入力の誤りは、DB に触る前に 400 になる） */
const send = async (
  method: 'GET' | 'PUT',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = AUTH,
) => {
  app ??= await buildApp({ config, verifier: fakeVerifier, logger: false });
  return app.inject({ method, url, headers, payload: payload as object });
};
const PRIVACY = {
  memoUsageConsent: true,
  locationUsageConsent: false,
  calendarUsageConsent: false,
};

describe('設定の API（入力の確かめ）', () => {
  it('認証が無ければ 401', async () => {
    for (const url of [
      '/api/privacy-settings',
      '/api/point-programs',
      '/api/notification-settings',
    ]) {
      expect((await send('GET', url, undefined, {})).statusCode).toBe(401);
      expect((await send('PUT', url, {}, {})).statusCode).toBe(401);
    }
  });

  it('プライバシー：3つとも真偽値で必須。知らない項目は受け付けない', async () => {
    for (const body of [
      {},
      { memoUsageConsent: true, locationUsageConsent: false },
      { ...PRIVACY, calendarUsageConsent: 'yes' },
      { ...PRIVACY, notificationEnabled: true },
    ]) {
      expect((await send('PUT', '/api/privacy-settings', body)).statusCode).toBe(400);
    }
    // 正しい入力は確かめを通り、DB が無いので 500 になる
    expect((await send('PUT', '/api/privacy-settings', PRIVACY)).statusCode).toBe(500);
  });

  it('ポイント：6種類のコードの配列。知らないコード・重複・知らない項目は受け付けない', async () => {
    for (const body of [
      {},
      { enabledProgramCodes: 'ponta' },
      { enabledProgramCodes: ['tpoint'] },
      { enabledProgramCodes: ['ponta', 'ponta'] },
      { enabledProgramCodes: [], isEnabled: true },
    ]) {
      expect((await send('PUT', '/api/point-programs', body)).statusCode).toBe(400);
    }
    for (const enabledProgramCodes of [[], ['ponta', 'nanaco']]) {
      const res = await send('PUT', '/api/point-programs', { enabledProgramCodes });
      expect(res.statusCode).toBe(500);
    }
  });

  it('通知：真偽値で必須。知らない項目は受け付けない', async () => {
    for (const body of [
      {},
      { notificationEnabled: 1 },
      { notificationEnabled: true, deliveryAvailable: true },
    ]) {
      expect((await send('PUT', '/api/notification-settings', body)).statusCode).toBe(400);
    }
    const res = await send('PUT', '/api/notification-settings', { notificationEnabled: true });
    expect(res.statusCode).toBe(500);
  });
});
