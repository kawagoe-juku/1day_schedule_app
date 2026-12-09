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
const fields = (res: { json(): { error: { details?: { field: string }[] } } }) =>
  res.json().error.details?.map((d) => d.field);

describe('メモの API（入力の確かめ）', () => {
  it('認証が無ければ 401', async () => {
    for (const [method, url] of [
      ['GET', '/api/memos'],
      ['POST', '/api/memos'],
      ['PUT', '/api/memos/1'],
      ['DELETE', '/api/memos/1'],
    ] as const) {
      expect((await send(method, url, undefined, {})).statusCode).toBe(401);
    }
  });

  it('ID が数字でない・範囲外なら 400', async () => {
    for (const id of ['abc', '0', '-1', '2147483648', '1.5']) {
      expect((await send('PUT', `/api/memos/${id}`, { memoText: 'a' })).statusCode).toBe(400);
      expect((await send('DELETE', `/api/memos/${id}`)).statusCode).toBe(400);
    }
  });

  it('本文は 1〜255 文字。空・空白や改行だけ・制御文字は受け付けない', async () => {
    for (const memoText of ['', '  ', '\n \n', 'あ'.repeat(256), '😀'.repeat(256), '卵\u0000', 1]) {
      const res = await send('POST', '/api/memos', { memoText });
      expect(res.statusCode).toBe(400);
      expect(fields(res)).toEqual(['memoText']);
    }
    const blank = await send('POST', '/api/memos', { memoText: ' \n ' });
    expect(blank.json().error.details[0].message).toBe('メモ本文を入力してください');
    expect(fields(await send('POST', '/api/memos', {}))).toEqual(['memoText']);
    expect((await send('POST', '/api/memos', { memoText: 'a', title: 'b' })).statusCode).toBe(400);
  });

  it('文字数は符号位置で数える（絵文字 255 個は入力の確かめを通り、DB が無いので 500 になる）', async () => {
    expect((await send('POST', '/api/memos', { memoText: '😀'.repeat(255) })).statusCode).toBe(500);
    // 改行（\r\n）は1文字に数える
    const lines = `${'あ'.repeat(127)}\r\n${'い'.repeat(127)}`;
    expect((await send('POST', '/api/memos', { memoText: lines })).statusCode).toBe(500);
  });

  it('更新は、本文かチェックのどちらかが要る。チェックは重複なしの 0 以上の整数', async () => {
    for (const body of [
      {},
      { memoText: '' },
      { checkedLines: [1, 1] },
      { checkedLines: [-1] },
      { checkedLines: [0.5] },
      { checkedLines: '0' },
      { memoText: 'a', unknown: true },
    ]) {
      expect((await send('PUT', '/api/memos/1', body)).statusCode).toBe(400);
    }
    expect(fields(await send('PUT', '/api/memos/1', { checkedLines: [1, 1] }))).toEqual([
      'checkedLines',
    ]);
  });

  it('DB が未設定なら 500（内部の文は返さない）', async () => {
    const res = await send('GET', '/api/memos');
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('DATABASE_URL');
  });
});
