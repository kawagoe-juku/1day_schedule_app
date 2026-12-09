import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { AUTH, fakeVerifier } from '../helpers/route-app.js';

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
});

const BOUNDARY = 'test-boundary';
/** 録音データ1つの multipart の本文 */
const multipart = (bytes: number) =>
  Buffer.concat([
    Buffer.from(
      `--${BOUNDARY}\r\ncontent-disposition: form-data; name="audio"; filename="a.webm"\r\n` +
        'content-type: application/octet-stream\r\n\r\n',
    ),
    Buffer.alloc(bytes, 1),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`),
  ]);

async function send(env: NodeJS.ProcessEnv, bytes = 1024, headers = AUTH) {
  app = await buildApp({
    config: loadConfig({ NODE_ENV: 'test', ...env }),
    verifier: fakeVerifier,
    logger: false,
  });
  return app.inject({
    method: 'POST',
    url: '/api/speech/transcribe',
    headers: { ...headers, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipart(bytes),
  });
}

describe('POST /api/speech/transcribe（準備のみ）', () => {
  it('認証が無ければ 401', async () => {
    expect((await send({}, 1024, {} as typeof AUTH)).statusCode).toBe(401);
  });

  it.each([{}, { FEATURE_VOICE_INPUT: 'true' }])(
    '録音データを受け取っても 501 FEATURE_DISABLED を返し、外部を呼ばない（%o）',
    async (env) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const res = await send(env);
      expect(res.statusCode).toBe(501);
      expect(res.json().error.code).toBe('FEATURE_DISABLED');
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('2MB を超える録音データは 413', async () => {
    expect((await send({}, 2 * 1024 * 1024 + 1)).statusCode).toBe(413);
  });

  it('multipart を受け付けるのは、この API だけ', async () => {
    await send({});
    const res = await app!.inject({
      method: 'POST',
      url: '/api/memos',
      headers: { ...AUTH, 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
      payload: multipart(16),
    });
    expect(res.statusCode).toBe(415);
  });
});
