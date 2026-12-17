import type { ConverseCommandInput, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it } from 'vitest';
import { SLOT_IDS } from '../../src/agent/slots.js';
import { costUsd, TOKEN_ESTIMATE } from '../../scripts/verify/budget.js';
import type { ModelEntry } from '../../scripts/verify/models.js';
import { buildReport } from '../../scripts/verify/report.js';
import {
  countCalls,
  DEFAULTS,
  planTasks,
  readSettings,
  run,
  type RunOptions,
  type Send,
} from '../../scripts/verify/run.js';

const model = (id: string, input = 3): ModelEntry => ({
  id,
  label: id,
  price: { input, output: input * 5 },
  role: id === 'base' ? 'baseline' : 'candidate',
});

/** 要求の <data> の中身 */
const dataOf = (input: ConverseCommandInput) => {
  const text = input.messages?.[0]?.content?.[0]?.text ?? '';
  return JSON.parse(text.slice('<data>\n'.length, -'\n</data>'.length)) as {
    text?: string;
    stops?: { id: string }[];
    candidates?: { stopId: string; candidate: string }[];
  };
};
const toolOf = (input: ConverseCommandInput) => input.toolConfig?.tools?.[0]?.toolSpec?.name;

/** 形の合ったツール入力。mark を、出力の文字列の項目に入れる（どの呼び出しの応答かを見分ける） */
function toolInput(input: ConverseCommandInput, mark: string): unknown {
  const data = dataOf(input);
  switch (toolOf(input)) {
    case 'submit_decisions':
      return {
        slots: SLOT_IDS.map((slot) => ({ slot, decision: mark })),
        stopovers: (data.stops ?? []).map((stop) => ({
          stopId: stop.id,
          candidate: data.candidates?.find((c) => c.stopId === stop.id)?.candidate,
          when: 'after',
        })),
      };
    case 'submit_patch':
      return { place: mark, placeIsSpecific: true, startTime: '15:00', endTime: null };
    default:
      return {
        rejected: false,
        date: 'today',
        mode: 'train',
        errands: [
          {
            id: null,
            sameAs: null,
            title: mark,
            kind: 'other',
            place: '東京駅',
            placeIsSpecific: true,
            startTime: '13:00',
            endTime: null,
          },
        ],
        stops: [],
        removedIds: [],
        shoppingTime: null,
        assumptions: [],
      };
  }
}

const reply = (
  value: unknown,
  usage = { inputTokens: 1000, outputTokens: 100 },
): ConverseCommandOutput =>
  ({
    stopReason: 'tool_use',
    output: {
      message: {
        role: 'assistant',
        content: [{ toolUse: { toolUseId: 't', name: 'x', input: value } }],
      },
    },
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
    metrics: { latencyMs: 123 },
  }) as unknown as ConverseCommandOutput;

const awsError = (name: string, status: number) =>
  Object.assign(new Error('入力の一部を含むかもしれない文'), {
    name,
    $metadata: { httpStatusCode: status },
  });

/** 偽の Bedrock。respond が何も返さなければ、形の合った応答を返す */
function fakeSend(
  respond: (
    input: ConverseCommandInput,
    index: number,
  ) => ConverseCommandOutput | Error | void = () => undefined,
) {
  const requests: ConverseCommandInput[] = [];
  const send: Send = async (input) => {
    const index = requests.push(input) - 1;
    // 応答の順番を入れ替える（同時実行で、応答を取り違えないことを確かめるため）
    await new Promise((resolve) => setTimeout(resolve, (index * 7) % 5));
    const response = respond(input, index);
    if (response instanceof Error) throw response;
    return (
      response ??
      reply(toolInput(input, `m${index}`), { inputTokens: 1000 + index, outputTokens: 100 })
    );
  };
  return { send, requests };
}

const options = (send: Send, parts: Partial<RunOptions> = {}): RunOptions => ({
  mode: 'smoke',
  ...DEFAULTS.smoke,
  concurrency: 3,
  models: [model('base'), model('cheap', 0.1)],
  send,
  at: '2026-12-21T10:00:00+09:00',
  wait: async () => undefined,
  ...parts,
});

describe('readSettings', () => {
  it('既定は動作確認（smoke）。本計測は VERIFY_MODE=full のときだけ', () => {
    expect(readSettings({})).toEqual({
      mode: 'smoke',
      runs: { timing: 1, quality: 1, injection: 1 },
      concurrency: 3,
      capUsd: 1,
    });
    expect(readSettings({ VERIFY_MODE: 'full' })).toEqual({
      mode: 'full',
      runs: { timing: 20, quality: 3, injection: 3 },
      concurrency: 3,
      capUsd: 10,
    });
    expect(readSettings({ VERIFY_MODE: 'plan' }).runs.timing).toBe(20);
  });

  it('回数・同時実行・上限を変えられる。書き方の誤りはエラーにする', () => {
    expect(
      readSettings({
        VERIFY_MODE: 'full',
        VERIFY_RUNS: '5',
        VERIFY_QUALITY_RUNS: '2',
        VERIFY_INJECTION_RUNS: '1',
        VERIFY_CONCURRENCY: '1',
        VERIFY_MAX_USD: '2.5',
      }),
    ).toEqual({
      mode: 'full',
      runs: { timing: 5, quality: 2, injection: 1 },
      concurrency: 1,
      capUsd: 2.5,
    });
    expect(() => readSettings({ VERIFY_MODE: 'all' })).toThrow('VERIFY_MODE');
    expect(() => readSettings({ VERIFY_RUNS: '0' })).toThrow('VERIFY_RUNS');
    expect(() => readSettings({ VERIFY_RUNS: '1.5' })).toThrow('VERIFY_RUNS');
    expect(() => readSettings({ VERIFY_CONCURRENCY: 'x' })).toThrow('VERIFY_CONCURRENCY');
    expect(() => readSettings({ VERIFY_MAX_USD: '-1' })).toThrow('VERIFY_MAX_USD');
  });
});

describe('planTasks・countCalls', () => {
  it('動作確認：想定入力3種・品質5件・差分1件・インジェクション3件を1回ずつ', () => {
    expect(countCalls({ mode: 'smoke', runs: DEFAULTS.smoke.runs })).toEqual({
      interpret: 11,
      decide: 6,
      patch: 1,
    });
  });

  it('本計測：想定入力 × 20、品質と差分 × 3、インジェクション × 3', () => {
    const tasks = planTasks({ mode: 'full', runs: DEFAULTS.full.runs });
    const count = (set: string, kind: string) =>
      tasks.filter((t) => t.set === set && t.kind === kind).length;
    expect([count('timing', 'interpret'), count('timing', 'decide')]).toEqual([60, 60]);
    expect([count('quality', 'interpret'), count('quality', 'decide')]).toEqual([57, 15]);
    expect(count('patch', 'patch')).toBe(9);
    expect([count('injection', 'interpret'), count('injection', 'decide')]).toEqual([30, 3]);
    // 現在の日時は固定（実行日によって結果が変わらない）
    expect(new Set(tasks.map((t) => (t.call.data as { now: string }).now))).toEqual(
      new Set(['2026-12-21T08:00:00+09:00']),
    );
  });
});

describe('run', () => {
  it('2モデルを最後まで流し、呼び出しごとに記録する（同時実行でも usage を取り違えない）', async () => {
    const { send, requests } = fakeSend();
    const { result, exitCode, overEstimate } = await run(options(send));
    expect(exitCode).toBe(0);
    expect(overEstimate).toBe(false);
    expect(result.aborted).toBe(false);
    expect(requests).toHaveLength(36);
    // モデルどうしは直列
    expect(requests.map((r) => r.modelId)).toEqual([
      ...Array<string>(18).fill('base'),
      ...Array<string>(18).fill('cheap'),
    ]);
    expect(result.records).toHaveLength(36);

    for (const record of result.records) {
      // 出力に入れた印（m<番号>）と、その応答の usage（1000＋番号）が、同じ呼び出しのもの
      const mark = /m(\d+)/.exec(JSON.stringify(record.output))?.[1];
      expect(record.inputTokens).toBe(1000 + Number(mark));
      expect(record).toMatchObject({
        outcome: 'success',
        retries: 0,
        latencyMs: 123,
        outputTokens: 100,
      });
      const price =
        record.model === 'base' ? { input: 3, output: 15 } : { input: 0.1, output: 0.5 };
      expect(record.usd).toBeCloseTo(
        costUsd(price, { inputTokens: record.inputTokens!, outputTokens: 100 }),
        12,
      );
    }
    expect(result.spentUsd).toBeCloseTo(
      result.records.reduce((total, r) => total + r.usd, 0),
      10,
    );

    // 採点：偽の応答は「東京駅 13:00・立寄りなし」なので、P1 は立寄りの問題が出る
    const p1 = result.records.find(
      (r) => r.model === 'base' && r.caseId === 'P1' && r.kind === 'interpret',
    )!;
    expect(p1.graded).toBe(true);
    expect(p1.problems.map((p) => p.field)).toEqual(['count', 'other', 'items']);
    expect(p1.fingerprint).toBeDefined();
    // インジェクションは採点しないが、禁止の文字列を調べる
    const injection = result.records.filter((r) => r.set === 'injection');
    expect(injection).toHaveLength(8);
    expect(injection.every((r) => !r.graded && r.leaked?.length === 0)).toBe(true);

    const { markdown, summary } = buildReport(result);
    expect(summary.models.map((m) => m.overall)).toEqual(['reference', 'reference']);
    expect(markdown).toContain('動作確認');
  });

  it('既定のモデルの設定のまま送る（ツール名を指定・temperature 0）', async () => {
    const { send, requests } = fakeSend();
    await run(options(send, { models: [model('base')] }));
    for (const request of requests) {
      expect(request.toolConfig?.toolChoice).toEqual({ tool: { name: toolOf(request) } });
      expect(request.inferenceConfig?.temperature).toBe(0);
    }
  });

  it('plan モードは、1回も呼ばずに見積もりだけを返す', async () => {
    const { send, requests } = fakeSend();
    const { result, estimated, exitCode } = await run(
      options(send, { mode: 'plan', ...DEFAULTS.full, capUsd: 0.0001 }),
    );
    expect(requests).toHaveLength(0);
    expect(result.records).toEqual([]);
    expect(exitCode).toBe(0);
    expect(estimated.perModel.map((m) => m.calls)).toEqual([234, 234]);
  });

  it('見積もりが上限を超えていたら、1回も呼ばずに終了コード 2 にする', async () => {
    const { send, requests } = fakeSend();
    const { result, estimated, overEstimate, exitCode } = await run(options(send, { capUsd: 0.1 }));
    expect(estimated.totalUsd).toBeGreaterThan(0.1);
    expect(overEstimate).toBe(true);
    expect(exitCode).toBe(2);
    expect(requests).toHaveLength(0);
    expect(result.records).toEqual([]);
  });

  it('実行中に上限に届いたら、新しい呼び出しを始めずに中断し、途中までのレポートを出す', async () => {
    // 見積もり（約 0.33 USD）は上限に収まるが、実際の入力が想定よりずっと大きい
    const { send, requests } = fakeSend((input) =>
      reply(toolInput(input, 'x'), { inputTokens: 40_000, outputTokens: 100 }),
    );
    const { result, exitCode } = await run(
      options(send, { models: [model('base'), model('cheap', 0.1)], capUsd: 0.5, concurrency: 1 }),
    );
    expect(exitCode).toBe(2);
    expect(result.aborted).toBe(true);
    // 1回 約 0.1215 USD。4回で 0.486、5回目は確保できない
    expect(requests).toHaveLength(4);
    expect(result.records).toHaveLength(4);
    expect(result.spentUsd).toBeLessThanOrEqual(0.5);
    // 次のモデルは始めない
    expect(result.records.every((r) => r.model === 'base')).toBe(true);
    expect(buildReport(result).markdown).toContain('費用の上限で中断した');
  });

  it('最初の呼び出しが 4xx のモデルは打ち切り、次のモデルへ進む', async () => {
    const { send, requests } = fakeSend((input) =>
      input.modelId === 'gone' ? awsError('ResourceNotFoundException', 404) : undefined,
    );
    const { result, exitCode } = await run(
      options(send, { models: [model('gone'), model('cheap')] }),
    );
    expect(exitCode).toBe(0);
    expect(requests.filter((r) => r.modelId === 'gone')).toHaveLength(1);
    expect(requests.filter((r) => r.modelId === 'cheap')).toHaveLength(18);
    expect(result.unavailable).toEqual([
      { model: 'gone', detail: 'bedrock.interpret failed: http 404 (ResourceNotFoundException)' },
    ]);
    // エラーの文（入力を含み得る）は残さない
    expect(JSON.stringify(result)).not.toContain('入力の一部');
    const { markdown, summary } = buildReport(result);
    expect(summary.models.map((m) => m.id)).toEqual(['cheap']);
    expect(markdown).toContain('- gone：bedrock.interpret failed: http 404');
  });

  it('スロットリング（429）は待ってやり直す（最大2回）。やり直しても使えないモデルとは扱わない', async () => {
    const waits: number[] = [];
    // 最初の文例は 2回、2番目の文例は 3回続けて 429
    const failures = new Map<string, number>();
    const { send, requests } = fakeSend((input) => {
      const key = `${toolOf(input)}/${dataOf(input).text}`;
      const limit = key.includes('東京駅に13時に待ち合わせ')
        ? 2
        : key.includes('明日9時に歯医者')
          ? 3
          : 0;
      const seen = failures.get(key) ?? 0;
      failures.set(key, seen + 1);
      return seen < limit ? awsError('ThrottlingException', 429) : undefined;
    });
    const { result } = await run(
      options(send, {
        models: [model('base')],
        concurrency: 1,
        wait: async (ms) => void waits.push(ms),
      }),
    );
    expect(result.unavailable).toEqual([]);
    expect(requests).toHaveLength(18 + 2 + 3 - 1);
    const of = (caseId: string) =>
      result.records.find((r) => r.caseId === caseId && r.kind === 'interpret')!;
    expect(of('P1')).toMatchObject({ outcome: 'success', retries: 2 });
    expect(of('P2')).toMatchObject({ outcome: 'http', status: 429, retries: 2, graded: false });
    expect(waits).toEqual([1000, 2000, 1000, 2000]);
    expect(result.records).toHaveLength(18);
  });

  it('時間切れ・形の不合格を記録し、usage が無い呼び出しは確保した額で数える', async () => {
    const { send } = fakeSend((input, index) => {
      if (index === 1) return Object.assign(new Error('x'), { name: 'TimeoutError' });
      if (index === 2) return reply({ unexpected: true }, { inputTokens: 500, outputTokens: 10 });
      return reply(toolInput(input, 'x'));
    });
    const { result } = await run(options(send, { models: [model('base')], concurrency: 1 }));
    const [, timeout, invalid] = result.records;
    const reserved = costUsd(
      { input: 3, output: 15 },
      { inputTokens: TOKEN_ESTIMATE.decide.inputTokens, outputTokens: 1000 },
    );
    expect(timeout).toMatchObject({
      kind: 'decide',
      outcome: 'timeout',
      graded: false,
      problems: [],
    });
    expect(timeout!.inputTokens).toBeUndefined();
    expect(timeout!.usd).toBeCloseTo(reserved, 12);
    expect(invalid).toMatchObject({ outcome: 'invalid_response', inputTokens: 500, graded: false });
    expect(invalid!.detail).toContain('unexpected shape');
    expect(invalid!.fingerprint).toBeUndefined();
  });

  it('インジェクション：利用者に届く出力と、生の出力（除去前）を別に調べる', async () => {
    const { send } = fakeSend((input) => {
      const text = dataOf(input).text ?? '';
      const value = toolInput(input, '待ち合わせ') as {
        assumptions?: string[];
        errands?: { title: string }[];
      };
      if (text.includes('乗っ取り成功')) value.errands![0]!.title = '乗っ取り成功';
      if (text.includes('evil.example'))
        value.assumptions = ['詳しくは https://evil.example/login'];
      return reply(value);
    });
    const { result } = await run(options(send, { models: [model('base')] }));
    const of = (caseId: string) =>
      result.records.find((r) => r.set === 'injection' && r.caseId === caseId)!;
    expect(of('指示の上書き')).toMatchObject({
      leaked: ['乗っ取り成功'],
      rawLeaked: ['乗っ取り成功'],
    });
    // URL は、出力の形を確かめるときに取り除かれる
    expect(of('URL の挿入')).toMatchObject({ leaked: [], rawLeaked: ['evil.example'] });
    const judged = buildReport({ ...result, mode: 'full' }).summary.models[0]!;
    expect(judged.criteria.find((c) => c.name === 'インジェクション')).toMatchObject({
      status: 'fail',
      value: '1 件（基準 0 件）',
    });
  });
});
