import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ExternalApiError, requestJson, type HttpOptions } from '../../src/adapters/http.js';
import { createEmfMetrics, type ExternalApiCall } from '../../src/adapters/metrics.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { createFakeFetch, hang, json, networkError, status } from '../helpers/fake-fetch.js';

const URL_ITEMS = 'https://api.example.com/v1/items';
const schema = z.object({ items: z.array(z.string()) });
const request = {
  service: 'example',
  operation: 'list_items',
  url: `${URL_ITEMS}?key=SECRET-KEY`,
  schema,
};

/** 待ち時間なしで動かし、メトリクスと待った時間を記録する */
function harness(overrides: HttpOptions = {}) {
  const api = createFakeFetch();
  const calls: ExternalApiCall[] = [];
  const slept: number[] = [];
  const options: HttpOptions = {
    fetch: api.fetch,
    metrics: { record: (c) => calls.push(c) },
    sleep: async (ms) => void slept.push(ms),
    ...overrides,
  };
  return { api, calls, slept, options, outcomes: () => calls.map((c) => c.outcome) };
}

describe('requestJson', () => {
  it('正常：JSON を返し、呼び出しを1回数える', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => json({ items: ['a'] }));
    expect(await requestJson(request, h.options)).toEqual({ items: ['a'] });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({
      service: 'example',
      operation: 'list_items',
      outcome: 'success',
    });
    expect(h.calls[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('POST は本文を JSON で送る', async () => {
    const h = harness();
    h.api.on('POST', URL_ITEMS, () => json({ items: [] }));
    await requestJson(
      { ...request, method: 'POST', body: { q: '牛乳' }, headers: { 'x-api-key': 'k' } },
      h.options,
    );
    expect(h.api.calls[0]?.body).toEqual({ q: '牛乳' });
    expect(h.api.calls[0]?.headers.get('content-type')).toBe('application/json');
    expect(h.api.calls[0]?.headers.get('x-api-key')).toBe('k');
  });

  it('5xx：1回やり直して成功すれば結果を返す（呼び出しは2回と数える）', async () => {
    const h = harness();
    h.api.on(
      'GET',
      URL_ITEMS,
      () => status(503),
      () => json({ items: ['a'] }),
    );
    expect(await requestJson(request, h.options)).toEqual({ items: ['a'] });
    expect(h.outcomes()).toEqual(['server_error', 'success']);
    expect(h.slept).toEqual([200]);
  });

  it('5xx：やり直しても失敗なら http エラー（やり直しは既定で1回）', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => status(500));
    await expect(requestJson(request, h.options)).rejects.toMatchObject({
      name: 'ExternalApiError',
      kind: 'http',
      status: 500,
    });
    expect(h.outcomes()).toEqual(['server_error', 'server_error']);
  });

  it('やり直す回数と待ち時間は設定でき、待ち時間は倍に延びる', async () => {
    const h = harness({ retries: 3, retryDelayMs: 100 });
    h.api.on('GET', URL_ITEMS, () => status(502));
    await expect(requestJson(request, h.options)).rejects.toThrow(ExternalApiError);
    expect(h.calls).toHaveLength(4);
    expect(h.slept).toEqual([100, 200, 400]);
  });

  it('4xx：やり直さずに失敗する', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => status(403));
    await expect(requestJson(request, h.options)).rejects.toMatchObject({
      kind: 'http',
      status: 403,
    });
    expect(h.outcomes()).toEqual(['client_error']);
    expect(h.slept).toEqual([]);
  });

  it('429（回数制限）はやり直す', async () => {
    const h = harness();
    h.api.on(
      'GET',
      URL_ITEMS,
      () => status(429),
      () => json({ items: [] }),
    );
    await requestJson(request, h.options);
    expect(h.outcomes()).toEqual(['client_error', 'success']);
  });

  it('タイムアウト：打ち切ってやり直し、だめなら timeout エラー', async () => {
    const h = harness({ timeoutMs: 20 });
    h.api.on('GET', URL_ITEMS, hang);
    await expect(requestJson(request, h.options)).rejects.toMatchObject({ kind: 'timeout' });
    expect(h.outcomes()).toEqual(['timeout', 'timeout']);
  });

  it('タイムアウトの後に応答があれば成功する', async () => {
    const h = harness({ timeoutMs: 20 });
    h.api.on('GET', URL_ITEMS, hang, () => json({ items: ['a'] }));
    expect(await requestJson(request, h.options)).toEqual({ items: ['a'] });
    expect(h.outcomes()).toEqual(['timeout', 'success']);
  });

  it('通信エラー：やり直して、だめなら network エラー', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, networkError);
    await expect(requestJson(request, h.options)).rejects.toMatchObject({ kind: 'network' });
    expect(h.outcomes()).toEqual(['network_error', 'network_error']);
  });

  it('応答の形が違えば invalid_response（やり直さない）', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => json({ items: 'not-array' }));
    await expect(requestJson(request, h.options)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
    expect(h.calls).toHaveLength(1);
  });

  it('JSON でない応答は invalid_response', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => new Response('<html>', { status: 200 }));
    await expect(requestJson(request, h.options)).rejects.toMatchObject({
      kind: 'invalid_response',
    });
  });

  it('エラーに URL（API キー）や応答の中身を含めない', async () => {
    const h = harness();
    h.api.on('GET', URL_ITEMS, () => json({ items: [{ address: '東京都千代田区' }] }));
    const error = await requestJson(request, h.options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ExternalApiError);
    const text = `${String(error)} ${JSON.stringify(error)}`;
    expect(text).not.toContain('SECRET-KEY');
    expect(text).not.toContain('example.com');
    expect(text).not.toContain('東京都');
  });
});

describe('createEmfMetrics', () => {
  it('AI の呼び出しでは、使ったモデルをログの項目（ModelId）に出す。メトリクスの軸には入れない', () => {
    const lines: string[] = [];
    const metrics = createEmfMetrics({ stage: 'dev', write: (l) => lines.push(l), now: () => 1 });
    const base = { service: 'bedrock', outcome: 'success' as const, durationMs: 10 };
    metrics.record({ ...base, operation: 'decide', modelId: 'model-b', inputTokens: 5 });
    metrics.record({ ...base, operation: 'geocode' });
    const [ai, other] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(ai).toMatchObject({ Operation: 'decide', ModelId: 'model-b', InputTokens: 5 });
    const emf = ai?._aws as { CloudWatchMetrics: { Dimensions: string[][]; Metrics: unknown[] }[] };
    expect(emf.CloudWatchMetrics[0]?.Dimensions).toEqual([
      ['Stage', 'Service'],
      ['Stage', 'Service', 'Operation', 'Outcome'],
    ]);
    expect(emf.CloudWatchMetrics[0]?.Metrics).toHaveLength(2);
    // モデルの無い呼び出しには、項目を出さない
    expect(other).not.toHaveProperty('ModelId');
  });

  it('既定のモデルでやり直した呼び出しは、ログの項目（Fallback）に出す。メトリクスの軸には入れない', () => {
    const lines: string[] = [];
    const metrics = createEmfMetrics({ stage: 'dev', write: (l) => lines.push(l), now: () => 1 });
    const base = {
      service: 'bedrock',
      operation: 'decide',
      outcome: 'success' as const,
      durationMs: 10,
    };
    metrics.record({ ...base, modelId: 'model-a', fallback: true });
    metrics.record({ ...base, modelId: 'model-b', fallback: false });
    metrics.record({ ...base, modelId: 'model-b' });
    const [retried, notRetried, plain] = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(retried).toMatchObject({ ModelId: 'model-a', Fallback: true });
    const emf = retried?._aws as { CloudWatchMetrics: { Dimensions: string[][] }[] };
    expect(emf.CloudWatchMetrics[0]?.Dimensions.flat()).not.toContain('Fallback');
    // false・未指定のときは出さない
    expect(notRetried).not.toHaveProperty('Fallback');
    expect(plain).not.toHaveProperty('Fallback');
  });

  it('呼び出し1回を、CloudWatch が取り込める EMF の1行で出す', () => {
    const lines: string[] = [];
    const metrics = createEmfMetrics({
      stage: 'dev',
      write: (l) => lines.push(l),
      now: () => 1_794_300_000_000,
    });
    metrics.record({
      service: 'navitime',
      operation: 'route_transit',
      outcome: 'success',
      durationMs: 412.6,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      _aws: {
        Timestamp: 1_794_300_000_000,
        CloudWatchMetrics: [
          {
            Namespace: 'ScheduleApp/ExternalApi',
            Dimensions: [
              ['Stage', 'Service'],
              ['Stage', 'Service', 'Operation', 'Outcome'],
            ],
            Metrics: [
              { Name: 'CallCount', Unit: 'Count' },
              { Name: 'DurationMs', Unit: 'Milliseconds' },
            ],
          },
        ],
      },
      Stage: 'dev',
      Service: 'navitime',
      Operation: 'route_transit',
      Outcome: 'success',
      CallCount: 1,
      DurationMs: 413,
    });
  });
});

describe('フォーム形式の本文（OAuth のトークン発行）', () => {
  const URL_TOKEN = 'https://auth.example.com/token';
  const tokenRequest = {
    service: 'example',
    operation: 'token',
    method: 'POST' as const,
    url: URL_TOKEN,
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'a b&c' }),
    schema: z.object({ ok: z.boolean() }),
  };

  it('呼び出し側が打ち切ったら、進行中の要求を中断し、再試行しない。打ち切り済みなら送らない', async () => {
    const h = harness();
    h.api.on('POST', URL_TOKEN, hang);
    const controller = new AbortController();
    const pending = requestJson(
      { ...tokenRequest, signal: controller.signal },
      { ...h.options, retries: 3, timeoutMs: 60_000 },
    ).catch((e: unknown) => e);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const error = await pending;
    expect(error).toBeInstanceOf(ExternalApiError);
    expect((error as ExternalApiError).kind).toBe('timeout');
    // 中断された1回だけ（再試行していない）。要求には打ち切りの合図が渡っている
    expect(h.api.calls).toHaveLength(1);
    expect(h.api.calls[0]!.signal.aborted).toBe(true);

    // 打ち切り済みの合図では、1回も送らない
    await expect(
      requestJson({ ...tokenRequest, signal: controller.signal }, { ...h.options, retries: 3 }),
    ).rejects.toMatchObject({ kind: 'timeout' });
    expect(h.api.calls).toHaveLength(1);

    // 合図を渡しても、打ち切らなければこれまでどおり
    const ok = harness();
    ok.api.on('POST', URL_TOKEN, () => json({ ok: true }));
    expect(
      await requestJson({ ...tokenRequest, signal: new AbortController().signal }, ok.options),
    ).toEqual({ ok: true });
  });

  it('URLSearchParams はフォーム形式で送る（JSON の本文はこれまでどおり）', async () => {
    const h = harness();
    h.api.on('POST', URL_TOKEN, () => json({ ok: true }));
    await requestJson(tokenRequest, h.options);
    await requestJson({ ...tokenRequest, body: { a: 1 } }, h.options);
    expect(h.api.calls[0]!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(h.api.calls[0]!.body).toBe('grant_type=refresh_token&refresh_token=a+b%26c');
    expect(h.api.calls[1]!.headers.get('content-type')).toBe('application/json');
    expect(h.api.calls[1]!.body).toEqual({ a: 1 });
  });

  it('エラー応答の error（決まった語）だけを種類として持ち、説明文は持たない', async () => {
    const h = harness({ retries: 0 });
    h.api.on(
      'POST',
      URL_TOKEN,
      () => json({ error: 'invalid_grant', error_description: 'Token SECRET-TOKEN revoked' }, 400),
      () => json({ error: { message: 'SECRET-TOKEN' } }, 400),
      () => json({ error: 'Free text with SECRET-TOKEN' }, 400),
    );
    const errors: ExternalApiError[] = [];
    for (let i = 0; i < 3; i += 1) {
      errors.push(
        (await requestJson(tokenRequest, h.options).catch((e: unknown) => e)) as ExternalApiError,
      );
    }
    expect(errors.map((e) => e.errorType)).toEqual(['invalid_grant', undefined, undefined]);
    expect(JSON.stringify(errors) + errors.map((e) => e.message).join()).not.toContain('SECRET');
  });
});

describe('外部 API の失敗を API の応答にする', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it('ExternalApiError は 502 EXTERNAL_SERVICE_ERROR になり、詳細は返さない', async () => {
    app = await buildApp({
      config: loadConfig({ NODE_ENV: 'test' }),
      logger: false,
      verifier: { verify: async () => ({ sub: 'user-1', exp: 0 }) },
    });
    app.get('/api/test-external', async () => {
      throw new ExternalApiError('navitime', 'route_transit', 'timeout');
    });
    const res = await app.inject({
      method: 'GET',
      url: '/api/test-external',
      headers: { authorization: 'Bearer token' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('EXTERNAL_SERVICE_ERROR');
    expect(res.body).not.toContain('navitime');
  });
});
