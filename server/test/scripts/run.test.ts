import type { ConverseCommandInput, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { describe, expect, it } from 'vitest';
import { SLOT_IDS } from '../../src/agent/slots.js';
import { costUsd } from '../../scripts/verify/budget.js';
import { CASES, decideData, FIXED_NOW } from '../../scripts/verify/cases.js';
import type { ModelEntry } from '../../scripts/verify/models.js';
import { buildReport } from '../../scripts/verify/report.js';
import {
  checkSplit,
  countCalls,
  DEFAULTS,
  inputTokenBound,
  MAX_CONSECUTIVE_FAILURES,
  outputFiles,
  planTasks,
  readSettings,
  run,
  settleDecisions,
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
        departureTime: null,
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

  it('文例の絞り込み（VERIFY_CASES）：空白と重複を除く。文例に無い ID はエラーにする', () => {
    expect(readSettings({}).cases).toBeUndefined();
    expect(readSettings({ VERIFY_CASES: '' }).cases).toBeUndefined();
    expect(readSettings({ VERIFY_CASES: ' ST-124, PT-1 ,ST-124,' }).cases).toEqual([
      'ST-124',
      'PT-1',
    ]);
    expect(() => readSettings({ VERIFY_CASES: 'ST-124,ST-999' })).toThrow('ST-999');
    // インジェクションの文例は、絞り込みの対象にできない
    expect(() => readSettings({ VERIFY_CASES: '指示の上書き' })).toThrow('VERIFY_CASES');
  });

  it('結果のファイル名（VERIFY_OUT）：英数字・ハイフン・下線だけ。無ければ、いつものファイル', () => {
    expect(readSettings({}).out).toBeUndefined();
    expect(readSettings({ VERIFY_OUT: 'subset-1_a' }).out).toBe('subset-1_a');
    expect(() => readSettings({ VERIFY_OUT: '../x' })).toThrow('VERIFY_OUT');
    expect(() => readSettings({ VERIFY_OUT: 'a/b' })).toThrow('VERIFY_OUT');
    expect(() => readSettings({ VERIFY_OUT: 'a'.repeat(41) })).toThrow('VERIFY_OUT');
    expect(outputFiles()).toEqual({
      markdown: 'logs/verify-models.md',
      json: 'logs/verify-models.json',
    });
    expect(outputFiles('subset1')).toEqual({
      markdown: 'logs/verify-models-subset1.md',
      json: 'logs/verify-models-subset1.json',
    });
  });
});

describe('分けた構成（VERIFY_SPLIT）', () => {
  it('readSettings：decide=<モデル ID> を読む。無ければ指定なし。書き方の誤りはエラーにする', () => {
    expect(readSettings({}).split).toBeUndefined();
    expect(readSettings({ VERIFY_SPLIT: '' }).split).toBeUndefined();
    expect(readSettings({ VERIFY_SPLIT: ' decide=cheap ' }).split).toEqual({ decide: 'cheap' });
    expect(
      readSettings({ VERIFY_SPLIT: 'decide=jp.anthropic.claude-haiku-4-5-20251001-v1:0' }).split,
    ).toEqual({ decide: 'jp.anthropic.claude-haiku-4-5-20251001-v1:0' });
    for (const bad of ['cheap', 'decide=', 'interpret=cheap', 'decide=a b', 'decide=a,patch=b']) {
      const split = () => readSettings({ VERIFY_SPLIT: bad }).split;
      if (bad === 'decide=a,patch=b') {
        // カンマ区切りは1つの ID として読まれ、モデルの照合（checkSplit）で止まる
        expect(() => checkSplit(split(), [model('base'), model('cheap')])).toThrow('VERIFY_SPLIT');
      } else {
        expect(split, bad).toThrow('VERIFY_SPLIT は decide=<モデル ID> の形');
      }
    }
  });

  it('checkSplit：基準のモデルと指定のモデルの両方を流す実行でだけ使える', () => {
    const models = [model('base'), model('cheap', 0.1)];
    expect(checkSplit(undefined, models)).toBeNull();
    expect(checkSplit({ decide: 'cheap' }, models)).toEqual({
      read: models[0],
      decide: models[1],
    });
    // 一覧に無い ID・この実行で流さないモデル
    expect(() => checkSplit({ decide: 'unknown' }, models)).toThrow(
      'この実行で流すモデルにありません',
    );
    // 基準のモデルを流さない実行
    expect(() => checkSplit({ decide: 'cheap' }, [model('cheap', 0.1)])).toThrow(
      '基準のモデルも流す実行でだけ',
    );
    // 基準のモデル自身は指定できない
    expect(() => checkSplit({ decide: 'base' }, models)).toThrow('基準のモデルは指定できません');
  });

  it('run：指定の誤りは、1回も呼ばずにエラーにする', async () => {
    const { send, requests } = fakeSend();
    await expect(run(options(send, { split: { decide: 'unknown' } }))).rejects.toThrow(
      'VERIFY_SPLIT',
    );
    expect(requests).toHaveLength(0);
  });

  it('run：呼び出しは増えない。plan では1回も呼ばない', async () => {
    const plain = fakeSend();
    await run(options(plain.send));
    const withSplit = fakeSend();
    const { result } = await run(options(withSplit.send, { split: { decide: 'cheap' } }));
    expect(withSplit.requests).toHaveLength(plain.requests.length);
    expect(result.split).toEqual({ decide: 'cheap' });
    // 判断を指定のモデルへ送り直してはいない（モデルごとの呼び出しの内訳が同じ）
    const byModel = (requests: ConverseCommandInput[]) =>
      requests.map((r) => `${r.modelId}/${toolOf(r)}`).sort();
    expect(byModel(withSplit.requests)).toEqual(byModel(plain.requests));

    const planned = fakeSend();
    const plan = await run(
      options(planned.send, { mode: 'plan', ...DEFAULTS.full, split: { decide: 'cheap' } }),
    );
    expect(planned.requests).toHaveLength(0);
    expect(plan.estimated.perModel.map((m) => m.calls)).toEqual([264, 264]);
  });

  it('run → レポート：分けた構成の行が出る（動作確認では合否を出さない）', async () => {
    const { send } = fakeSend();
    const { result } = await run(options(send, { split: { decide: 'cheap' } }));
    const { markdown, summary } = buildReport(result);
    expect(summary.split).toMatchObject({
      readModel: 'base',
      decideModel: 'cheap',
      overall: 'reference',
    });
    expect(markdown).toContain('| 分けた構成（読み取り base／判断 cheap） |');
    expect(summary.cheapest).toBeNull();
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
    // 品質：読み取り 26 文例（EX-6・EX-7 を足した）・判断 7 文例
    expect([count('quality', 'interpret'), count('quality', 'decide')]).toEqual([78, 21]);
    expect(count('patch', 'patch')).toBe(9);
    expect([count('injection', 'interpret'), count('injection', 'decide')]).toEqual([33, 3]);
    // 現在の日時は固定（実行日によって結果が変わらない）
    expect(new Set(tasks.map((t) => (t.call.data as { now: string }).now))).toEqual(
      new Set(['2026-12-21T08:00:00+09:00']),
    );
  });

  it('絞り込み：指定した文例だけを流す（動作確認の印は見ない）。インジェクションは流さない', () => {
    // ST-125 は動作確認の文例ではないが、指定すれば smoke でも流す
    const cases = ['ST-125', 'PT-2', 'P1'];
    for (const mode of ['smoke', 'full'] as const) {
      const tasks = planTasks({ mode, runs: { timing: 2, quality: 1, injection: 3 }, cases });
      expect(tasks.map((t) => `${t.caseId}/${t.kind}`)).toEqual([
        'P1/interpret',
        'P1/decide',
        'P1/interpret',
        'P1/decide',
        'ST-125/interpret',
        'ST-125/decide',
        'PT-2/patch',
      ]);
      expect(tasks.some((t) => t.set === 'injection')).toBe(false);
    }
    expect(
      countCalls({ mode: 'full', runs: { timing: 1, quality: 1, injection: 1 }, cases }),
    ).toEqual({ interpret: 2, decide: 2, patch: 1 });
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
    expect(estimated.perModel.map((m) => m.calls)).toEqual([264, 264]);
  });

  it('絞り込んだ実行は、その文例だけを呼び、レポートは合否を出さない', async () => {
    const { send, requests } = fakeSend();
    const { result, estimated, exitCode } = await run(
      options(send, { mode: 'full', ...DEFAULTS.full, cases: ['ST-124', 'PT-1'] }),
    );
    expect(exitCode).toBe(0);
    // 1モデルあたり：ST-124 の読み取りと判断、PT-1 の差分を 3 回ずつ
    expect(estimated.perModel.map((m) => m.calls)).toEqual([9, 9]);
    expect(requests).toHaveLength(18);
    expect(new Set(result.records.map((r) => r.caseId))).toEqual(new Set(['ST-124', 'PT-1']));
    expect(result.cases).toEqual(['ST-124', 'PT-1']);
    const { markdown, summary } = buildReport(result);
    expect(markdown).toContain('絞り込み（合否は出さない）：ST-124、PT-1');
    expect(summary.cheapest).toBeNull();
    expect(summary.onlyCases).toEqual(['ST-124', 'PT-1']);
    expect(summary.models.every((m) => m.overall === 'reference')).toBe(true);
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
    expect(result).toMatchObject({ aborted: true, stopped: 'budget', plannedPerModel: 18 });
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
    // 課金されない失敗は 0 USD
    expect(result.records.find((r) => r.model === 'gone')).toMatchObject({ status: 404, usd: 0 });
    expect(result.spentUsd).toBeCloseTo(
      result.records.filter((r) => r.model === 'cheap').reduce((total, r) => total + r.usd, 0),
      10,
    );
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
    const call = planTasks(options(send))[1]!.call;
    const reserved = costUsd(
      { input: 3, output: 15 },
      { inputTokens: inputTokenBound(call), outputTokens: call.maxTokens },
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

  it('断られたと分かる失敗（4xx）だけ 0 USD。通信の失敗・5xx・時間切れは確保した額で精算する', async () => {
    const { send } = fakeSend((_input, index) =>
      index === 2
        ? new Error('socket hang up')
        : index === 3
          ? Object.assign(new Error('x'), { name: 'TimeoutError' })
          : index === 4
            ? awsError('ValidationException', 400)
            : index === 5
              ? awsError('InternalServerException', 500)
              : undefined,
    );
    const { result } = await run(options(send, { models: [model('base')], concurrency: 1 }));
    expect(result.records[2]!.outcome).toBe('network');
    expect(result.records[2]!.usd).toBeGreaterThan(0.01);
    expect(result.records[3]!.outcome).toBe('timeout');
    expect(result.records[3]!.usd).toBeGreaterThan(0.01);
    expect(result.records[4]).toMatchObject({ outcome: 'http', status: 400, usd: 0 });
    expect(result.records[5]).toMatchObject({ outcome: 'http', status: 500 });
    expect(result.records[5]!.usd).toBeGreaterThan(0.01);
    expect(result.records).toHaveLength(18);
  });

  it('確保する入力は、送る文字列のバイト数より大きい（見積もりより安全側）', () => {
    for (const task of planTasks({ mode: 'full', runs: { timing: 1, quality: 1, injection: 1 } })) {
      const bytes = Buffer.byteLength(task.call.system + JSON.stringify(task.call.data), 'utf8');
      expect(inputTokenBound(task.call)).toBeGreaterThan(bytes + 2000);
    }
  });

  it('実際の費用が確保した額を上回った回数を数え、レポートに出す', async () => {
    const { send } = fakeSend((input, index) =>
      index === 1
        ? reply(toolInput(input, 'x'), { inputTokens: 200_000, outputTokens: 100 })
        : undefined,
    );
    const { result } = await run(options(send, { models: [model('base')], concurrency: 1 }));
    expect(result.reserveOverruns).toBe(1);
    expect(buildReport(result).markdown).toContain('確保した額を上回った呼び出し：1 回');
  });

  it('確保できないときは、実行中の呼び出しの精算を待って、同じ呼び出しでやり直す', async () => {
    const base = model('base');
    const settings = { mode: 'smoke' as const, runs: { timing: 0, quality: 0, injection: 1 } };
    const tasks = planTasks(settings);
    const reservations = tasks.map((t) =>
      costUsd(base.price, { inputTokens: inputTokenBound(t.call), outputTokens: t.call.maxTokens }),
    );
    // 見積もりは上限に収まるが、同時に確保できるのは1件だけ（小さい2件の和が上限を超える）。
    // 実際の費用は小さいので、精算のあとなら次を確保できる
    const capUsd = 0.075;
    const [smallest, second] = [...reservations].sort((a, b) => a - b);
    expect(smallest! + second!).toBeGreaterThan(capUsd);
    const { send, requests } = fakeSend((input) =>
      reply(toolInput(input, 'x'), { inputTokens: 10, outputTokens: 10 }),
    );
    const { result, exitCode } = await run(
      options(send, { ...settings, models: [base], concurrency: 3, capUsd }),
    );
    expect(tasks.length).toBeGreaterThanOrEqual(3);
    expect(exitCode).toBe(0);
    expect(result.aborted).toBe(false);
    expect(requests).toHaveLength(tasks.length);
    expect(result.records).toHaveLength(tasks.length);
  });

  it('スロットリングの待ちの間に中断されたら、送り直さない', async () => {
    const interrupt = new AbortController();
    const { send, requests } = fakeSend(() => awsError('ThrottlingException', 429));
    const { result } = await run(
      options(send, {
        concurrency: 1,
        signal: interrupt.signal,
        wait: async () => interrupt.abort(),
      }),
    );
    expect(requests).toHaveLength(1);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ outcome: 'http', status: 429, retries: 0 });
    expect(result).toMatchObject({ aborted: true, stopped: 'interrupted' });
  });

  it('応答時間は、スロットリングの待ちを含む全体で記録し、最後の1回の時間を別に持つ', async () => {
    const { send } = fakeSend((_input, index) =>
      index === 0 ? awsError('ThrottlingException', 429) : undefined,
    );
    const { result } = await run(
      options(send, {
        models: [model('base')],
        concurrency: 1,
        wait: () => new Promise((resolve) => setTimeout(resolve, 60)),
      }),
    );
    const [first, second] = result.records;
    expect(first).toMatchObject({ outcome: 'success', retries: 1 });
    expect(first!.ms).toBeGreaterThanOrEqual(55);
    expect(first!.attemptMs).toBeLessThan(50);
    expect(second!.ms - second!.attemptMs!).toBeLessThanOrEqual(1);
  });

  it('最初の呼び出しが通信の失敗（認証切れなど）なら、全体を止める', async () => {
    const { send, requests } = fakeSend(() =>
      Object.assign(new Error('x'), { name: 'CredentialsProviderError' }),
    );
    const { result, exitCode } = await run(options(send));
    expect(requests).toHaveLength(1);
    expect(exitCode).toBe(1);
    expect(result).toMatchObject({ aborted: true, stopped: 'auth', unavailable: [] });
    expect(result.records).toHaveLength(1);
    expect(buildReport(result).markdown).toContain('AWS へつながらない（認証切れの可能性）');
  });

  it('同じ種類の呼び出しで失敗が 10 回続いたモデルは打ち切り、次のモデルへ進む', async () => {
    // 読み取りは成功し、判断だけが毎回 400 になるモデル
    const { send, requests } = fakeSend((input) =>
      input.modelId === 'half' && toolOf(input) === 'submit_decisions'
        ? awsError('ValidationException', 400)
        : undefined,
    );
    const settings = {
      mode: 'full' as const,
      runs: { timing: 5, quality: 1, injection: 1 },
      capUsd: 10,
    };
    const planned = planTasks(settings).length;
    const { result, exitCode } = await run(
      options(send, { ...settings, models: [model('half'), model('cheap', 0.1)], concurrency: 1 }),
    );
    expect(MAX_CONSECUTIVE_FAILURES).toBe(10);
    const half = result.records.filter((r) => r.model === 'half');
    expect(half.filter((r) => r.kind === 'decide')).toHaveLength(10);
    expect(
      half.filter((r) => r.kind === 'decide').every((r) => r.outcome === 'http' && r.usd === 0),
    ).toBe(true);
    // 読み取りの成功をはさんでも、判断の失敗は続いていると数える
    expect(half.filter((r) => r.kind === 'interpret').every((r) => r.outcome === 'success')).toBe(
      true,
    );
    expect(half.length).toBeLessThan(planned);
    expect(result.unavailable).toEqual([
      {
        model: 'half',
        detail: '失敗が続けて 10 回（bedrock.decide failed: http 400 (ValidationException)）',
      },
    ]);
    // 次のモデルは最後まで流れる
    expect(requests.filter((r) => r.modelId === 'cheap')).toHaveLength(planned);
    expect(result.aborted).toBe(false);
    expect(exitCode).toBe(0);
    expect(buildReport(result).summary.models.map((m) => m.id)).toEqual(['cheap']);
  });

  it('失敗が続いても、成功をはさめば打ち切らない', async () => {
    // 読み取りは、9回失敗 → 1回成功 のくり返し（最初の1回は成功）
    let count = 9;
    const { send } = fakeSend((input) => {
      if (toolOf(input) !== 'submit_interpretation') return undefined;
      count += 1;
      return count % 10 === 0 ? undefined : awsError('InternalServerException', 500);
    });
    const settings = {
      mode: 'full' as const,
      runs: { timing: 10, quality: 1, injection: 1 },
      capUsd: 10,
    };
    const { result } = await run(
      options(send, { ...settings, models: [model('base')], concurrency: 1 }),
    );
    expect(result.unavailable).toEqual([]);
    expect(result.records).toHaveLength(planTasks(settings).length);
  });

  it('想定外の例外で止まったら、新しい呼び出しを始めず、途中までの結果を返す', async () => {
    // 5 番目の呼び出しがスロットリング → やり直しの待ちで、想定外の例外
    const { send, requests } = fakeSend((_input, index) =>
      index === 5 ? awsError('ThrottlingException', 429) : undefined,
    );
    const { result, exitCode, failure } = await run(
      options(send, {
        concurrency: 3,
        wait: async () => {
          throw new TypeError('出力の一部を含むかもしれない文');
        },
      }),
    );
    expect(exitCode).toBe(1);
    expect(result).toMatchObject({ aborted: true, stopped: 'error: TypeError' });
    expect(failure).toBeInstanceOf(TypeError);
    // 実行中だった分（同時 3 件）は終わるが、そのあとは呼ばない。次のモデルも始めない
    const sent = requests.length;
    expect(sent).toBeLessThanOrEqual(5 + 3);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(requests).toHaveLength(sent);
    expect(requests.every((r) => r.modelId === 'base')).toBe(true);
    // それまでの記録は残り、レポートを作れる。例外の文はレポートに入らない
    expect(result.records.length).toBeGreaterThanOrEqual(5);
    const { markdown, summary } = buildReport(result);
    expect(markdown).toContain('想定外のエラーで中断した（error: TypeError）');
    expect(JSON.stringify([markdown, summary, result])).not.toContain('出力の一部');
  });

  it('中断の合図（Ctrl-C）のあとは、新しい呼び出しを始めず、途中までの結果を返す', async () => {
    const interrupt = new AbortController();
    const { send, requests } = fakeSend((_input, index) => {
      if (index === 4) interrupt.abort();
      return undefined;
    });
    const { result, exitCode } = await run(
      options(send, { concurrency: 1, signal: interrupt.signal }),
    );
    expect(requests).toHaveLength(5);
    expect(result.records).toHaveLength(5);
    expect(exitCode).toBe(1);
    expect(result).toMatchObject({ aborted: true, stopped: 'interrupted' });
    expect(buildReport(result).markdown).toContain('手動で中断した');
  });

  it('採点は、プログラムが整えたあとの出力で行い、整える前の問題は参考として残す', async () => {
    // Haiku 4.5 の実際の出力と同じ形：「駅前の内科」を固有と判定、差分で用事の場所を写す
    const { send } = fakeSend((input) => {
      if (toolOf(input) === 'submit_patch') {
        return reply({ place: '新宿駅', placeIsSpecific: true, startTime: '15:00', endTime: null });
      }
      if (toolOf(input) === 'submit_interpretation') {
        const value = toolInput(input, '内科') as {
          errands: Record<string, unknown>[];
          stops: unknown[];
        };
        Object.assign(value.errands[0]!, { place: '駅前の内科', startTime: '10:00' });
        value.stops = [
          {
            id: null,
            category: 'drugstore',
            chain: null,
            perishable: false,
            timing: 'after',
            items: ['薬'],
          },
        ];
        return reply(value);
      }
      return undefined;
    });
    const { result } = await run(
      options(send, { models: [model('base')], cases: ['ST-124', 'PT-1'] }),
    );
    const of = (caseId: string, kind: string) =>
      result.records.find((r) => r.caseId === caseId && r.kind === kind)!;

    const read = of('ST-124', 'interpret');
    expect(read.problems).toEqual([]);
    expect(read.rawProblems).toEqual([
      { field: 'place', message: '用事1：固有の場所と判定している' },
    ]);
    // 出力は整える前のまま残し、整えて変わったときだけ、整えたあとも残す
    expect(read.output).toMatchObject({ errands: [{ placeIsSpecific: true }] });
    expect(read.normalized).toMatchObject({ errands: [{ placeIsSpecific: false }] });

    const patch = of('PT-1', 'patch');
    expect(patch.problems).toEqual([]);
    expect(patch.rawProblems).toEqual([{ field: 'place', message: '回答に無い場所を入れている' }]);
    expect(patch.normalized).toMatchObject({ place: null, startTime: '15:00' });

    // 整えても変わらない出力には、整えたあとを重ねて持たない
    const decided = of('ST-124', 'decide');
    expect(decided.rawProblems).toEqual(decided.problems);
    expect(decided.normalized).toBeUndefined();

    const { markdown, summary } = buildReport({ ...result, cases: undefined, mode: 'full' });
    expect(markdown).toContain('### 整える前の出力にだけあった問題（参考）');
    expect(markdown).toContain(
      '  - PT-1（差分の読み取り（AI①））：回答に無い場所を入れている（1 回）',
    );
    // 整える前の問題は、読み違いにも内容の合格率にも数えない
    expect(
      summary.models[0]?.criteria.find((c) => c.name === '読み違い（日付・時刻・場所）')?.value,
    ).toBe('0 件（基準 0 件）');
    expect(summary.models[0]?.content.interpret).toBe(1);
  });

  it('判断も、本番と同じ検証（前後の指定・生鮮品）に通したあとで採点する', async () => {
    // Haiku 4.5 の実際の出力と同じ形：どの立寄りも、自宅の近くの2番目の候補を、用事の前に置く
    const { send } = fakeSend((input) => {
      if (toolOf(input) !== 'submit_decisions') return undefined;
      const value = toolInput(input, 'x') as { stopovers: Record<string, unknown>[] };
      for (const s of value.stopovers) Object.assign(s, { candidate: 'c2', when: 'before' });
      return reply(value);
    });
    const { result } = await run(
      options(send, { models: [model('base')], cases: ['ST-127', 'ST-125', 'ST-139'] }),
    );
    const of = (caseId: string) =>
      result.records.find((r) => r.caseId === caseId && r.kind === 'decide')!;

    // ST-127「そのあと本屋に寄る」：前後の指定（after）のとおりに直る
    expect(of('ST-127').rawProblems).toEqual([
      { field: 'other', message: '立寄り s1 が after でない（before）' },
    ]);
    expect(of('ST-127').problems).toEqual([]);
    expect(of('ST-127').normalized).toMatchObject({
      stopovers: [{ stopId: 's1', candidate: 'c2', when: 'after' }],
    });
    // ST-125「その前に夕飯の買い物」：生鮮品でも、書かれた前後の指定を優先するので、前のまま（期待値は仮でない）
    expect(of('ST-125').provisional).toBeUndefined();
    expect(of('ST-125').problems).toEqual([]);
    expect(of('ST-125').normalized).toBeUndefined();
    expect(result.required).toContain('ST-125/decide');
    // 前後の指定が無い立寄りは、AI の選択のまま
    expect(of('ST-139').normalized).toBeUndefined();
  });

  it('settleDecisions：候補に無い番号・知らない立寄りの選択は、形の問題として見えるよう、そのまま残す', () => {
    const data = decideData(CASES.find((c) => c.id === 'ST-127')!.decide!.reference, {
      now: FIXED_NOW,
    });
    const slots = SLOT_IDS.map((slot) => ({ slot, decision: 'x' }));
    const stopovers = [
      { stopId: 's1', candidate: 'c99', when: 'before' as const },
      { stopId: 's9', candidate: 'c1', when: 'before' as const },
    ];
    expect(settleDecisions({ slots, stopovers }, data)).toEqual({ slots, stopovers });
    expect(settleDecisions({ slots, stopovers: [] }, data).stopovers).toEqual([]);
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
