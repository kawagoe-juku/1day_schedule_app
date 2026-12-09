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
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = AUTH,
) => {
  app ??= await buildApp({ config, verifier: fakeVerifier, logger: false });
  return app.inject({ method, url, headers, payload: payload as object });
};
const details = (res: { json(): { error: { details?: unknown[] } } }) => res.json().error.details;

describe('ルーティンの API（入力の確かめ）', () => {
  it('認証が無ければ 401', async () => {
    for (const [method, url] of [
      ['GET', '/api/routines'],
      ['POST', '/api/routines'],
      ['PUT', '/api/routines/1'],
      ['DELETE', '/api/routines/1'],
      ['PUT', '/api/routines/1/skip'],
    ] as const) {
      expect((await send(method, url, undefined, {})).statusCode).toBe(401);
    }
  });

  it('ID が数字でない・範囲外なら 400', async () => {
    for (const id of ['abc', '0', '2147483648']) {
      expect((await send('PUT', `/api/routines/${id}`, { routineName: 'a' })).statusCode).toBe(400);
      expect((await send('DELETE', `/api/routines/${id}`)).statusCode).toBe(400);
      expect((await send('PUT', `/api/routines/${id}/skip`, { skipped: true })).statusCode).toBe(
        400,
      );
    }
  });

  it('名称は必須で 255 文字まで。場所は 255 文字まで。知らない項目は受け付けない', async () => {
    for (const body of [
      {},
      { routineName: '' },
      { routineName: '   ' },
      { routineName: 'あ'.repeat(256) },
      { routineName: '😀'.repeat(256) },
      { routineName: '通院', locationName: '😀'.repeat(256) },
      { routineName: '通院\n' + '\u0000' },
      { routineName: '通院', locationName: 'あ'.repeat(256) },
      { routineName: '通院', memo: 'x' },
    ]) {
      expect((await send('POST', '/api/routines', body)).statusCode).toBe(400);
    }
    // 正しい入力は確かめを通り、DB が無いので 500 になる
    for (const body of [
      { routineName: 'あ'.repeat(255) },
      // 文字数は符号位置で数える（絵文字1つが1文字）
      { routineName: '😀'.repeat(255), locationName: '😀'.repeat(255) },
      { routineName: '通院', locationName: '', startTime: '00:00', endTime: '23:59' },
    ]) {
      expect((await send('POST', '/api/routines', body)).statusCode).toBe(500);
    }
  });

  it('時刻は HH:mm。片方だけ・開始が終了以後は、項目を示して 400', async () => {
    const post = (times: object) =>
      send('POST', '/api/routines', { routineName: '通院', ...times });
    for (const startTime of ['25:00', '9時', '9:00', '10:60', '10:00:00']) {
      const res = await post({ startTime, endTime: '23:00' });
      expect(res.statusCode).toBe(400);
      expect(details(res)).toEqual([
        { field: 'startTime', message: 'HH:mm（24時間制）で入力してください' },
      ]);
    }
    const pair = '開始時刻と終了時刻は、両方入力するか、両方空にしてください';
    expect(details(await post({ startTime: '10:00' }))).toEqual([
      { field: 'endTime', message: pair },
    ]);
    expect(details(await post({ endTime: '10:00' }))).toEqual([
      { field: 'startTime', message: pair },
    ]);
    for (const endTime of ['10:00', '09:59']) {
      expect(details(await post({ startTime: '10:00', endTime }))).toEqual([
        { field: 'endTime', message: '終了時刻は開始時刻より後にしてください' },
      ]);
    }
    // 更新（PUT）も同じ確かめ
    const put = await send('PUT', '/api/routines/1', { routineName: '通院', startTime: '10:00' });
    expect(put.statusCode).toBe(400);
  });

  it('スキップは skipped（真偽）だけを受け付ける', async () => {
    for (const body of [{}, { skipped: 'true' }, { skipped: true, date: '2026-12-09' }]) {
      expect((await send('PUT', '/api/routines/1/skip', body)).statusCode).toBe(400);
    }
  });
});
