import { describe, expect, it } from 'vitest';
import {
  costUsd,
  createBudget,
  estimate,
  estimateSplitPlan,
  TOKEN_ESTIMATE,
} from '../../scripts/verify/budget.js';
import { MODELS, selectModels } from '../../scripts/verify/models.js';

const price = { input: 3, output: 15 };

describe('費用の計算', () => {
  it('単価（100万トークンあたり）× トークン', () => {
    expect(costUsd(price, { inputTokens: 1_000_000, outputTokens: 0 })).toBe(3);
    expect(costUsd(price, { inputTokens: 2000, outputTokens: 1000 })).toBeCloseTo(0.021, 10);
  });

  it('分けた構成の1計画の見積もりは、読み取りを読み取りのモデルの単価、判断を判断のモデルの単価で出す', () => {
    const read = { id: 'a', label: 'A', price, role: 'baseline' as const };
    const decide = {
      id: 'b',
      label: 'B',
      price: { input: 1.1, output: 5.5 },
      role: 'reference' as const,
    };
    const expected =
      costUsd(read.price, TOKEN_ESTIMATE.interpret) + costUsd(decide.price, TOKEN_ESTIMATE.decide);
    expect(estimateSplitPlan(read, decide)).toBeCloseTo(expected, 12);
    // 同じモデルどうしなら、そのモデルだけの1計画と同じ。分けると、その間になる
    const all = (m: typeof read | typeof decide) => estimateSplitPlan(m, m);
    expect(estimateSplitPlan(read, decide)).toBeLessThan(all(read));
    expect(estimateSplitPlan(read, decide)).toBeGreaterThan(all(decide));
  });

  it('見積もりは、1モデルあたりの呼び出し数 × 想定トークン × 単価', () => {
    const models = [
      { id: 'a', label: 'A', price, role: 'baseline' as const },
      { id: 'b', label: 'B', price: { input: 0.3, output: 1.5 }, role: 'candidate' as const },
    ];
    const result = estimate(models, { interpret: 10, decide: 5, patch: 2 });
    const input = 10 * 3500 + 5 * 3500 + 2 * 1500;
    const output = 10 * 400 + 5 * 600 + 2 * 100;
    expect(result.perModel[0]).toEqual({
      id: 'a',
      calls: 17,
      inputTokens: input,
      outputTokens: output,
      usd: (input * 3 + output * 15) / 1_000_000,
    });
    expect(result.perModel[1]!.usd).toBeCloseTo(result.perModel[0]!.usd / 10, 10);
    expect(result.totalUsd).toBeCloseTo(result.perModel[0]!.usd * 1.1, 10);
    expect(TOKEN_ESTIMATE.patch).toEqual({ inputTokens: 1500, outputTokens: 100 });
  });
});

describe('費用の上限', () => {
  // 1回の確保：入力 1000 × 3 ＋ 出力の上限 1000 × 15 ＝ 0.018 USD
  const reserveOne = (budget: ReturnType<typeof createBudget>) => budget.reserve(price, 1000, 1000);

  it('上限ちょうどまでは確保でき、超えるなら確保しない', () => {
    const budget = createBudget(0.036);
    expect(reserveOne(budget)).toBeCloseTo(0.018, 10);
    expect(reserveOne(budget)).toBeCloseTo(0.018, 10);
    expect(reserveOne(budget)).toBeNull();
    expect(budget.spentUsd()).toBeCloseTo(0.036, 10);
  });

  it('精算すると、実際の額に置き換わり、空いた分をまた確保できる', () => {
    const budget = createBudget(0.02);
    const reserved = reserveOne(budget)!;
    expect(reserveOne(budget)).toBeNull();
    budget.settle(reserved, 0.004);
    expect(budget.spentUsd()).toBeCloseTo(0.004, 10);
    expect(reserveOne(budget)).toBeNull(); // 0.004 + 0.018 > 0.02
    expect(budget.reserve(price, 100, 1000)).toBeCloseTo(0.0153, 10);
  });

  it('usage が返らなかった呼び出しは、確保した額のまま数える', () => {
    const budget = createBudget(1);
    const reserved = reserveOne(budget)!;
    budget.settle(reserved, reserved);
    expect(budget.spentUsd()).toBeCloseTo(0.018, 10);
  });
});

describe('モデルの一覧', () => {
  it('既定は4モデルで、基準は Sonnet 4.6 の1つ', () => {
    expect(selectModels({}).map((m) => m.id)).toEqual([
      'jp.anthropic.claude-sonnet-4-6',
      'jp.anthropic.claude-haiku-5-5',
      'amazon.nova-lite-v1:0',
      'jp.anthropic.claude-haiku-4-5-20251001-v1:0',
    ]);
    expect(MODELS.filter((m) => m.role === 'baseline').map((m) => m.id)).toEqual([
      'jp.anthropic.claude-sonnet-4-6',
    ]);
    // 国内限定でない推論プロファイルは入れない
    expect(MODELS.every((m) => !/^(apac|global|us)\./.test(m.id))).toBe(true);
  });

  it('VERIFY_MODELS で絞り、一覧に無い ID はエラーにする', () => {
    expect(
      selectModels({
        VERIFY_MODELS: ' amazon.nova-lite-v1:0 , jp.anthropic.claude-sonnet-4-6',
      }).map((m) => m.id),
    ).toEqual(['jp.anthropic.claude-sonnet-4-6', 'amazon.nova-lite-v1:0']);
    expect(() => selectModels({ VERIFY_MODELS: 'unknown-model' })).toThrow('unknown-model');
  });

  it('VERIFY_EXTRA_MODELS の中で同じ ID が重なっていたらエラーにする', () => {
    const spec = 'amazon.nova-micro-v1:0@0.042@0.168';
    expect(() => selectModels({ VERIFY_EXTRA_MODELS: `${spec},${spec}` })).toThrow(
      'すでに一覧にあります',
    );
  });

  it('VERIFY_EXTRA_MODELS で候補を足せる。単価が無い・数字でないものはエラーにする', () => {
    const models = selectModels({ VERIFY_EXTRA_MODELS: 'amazon.nova-micro-v1:0@0.042@0.168' });
    expect(models.at(-1)).toEqual({
      id: 'amazon.nova-micro-v1:0',
      label: 'amazon.nova-micro-v1:0',
      price: { input: 0.042, output: 0.168 },
      role: 'candidate',
    });
    expect(
      selectModels({
        VERIFY_EXTRA_MODELS: 'amazon.nova-micro-v1:0@0.042@0.168',
        VERIFY_MODELS: 'amazon.nova-micro-v1:0',
      }),
    ).toHaveLength(1);
    for (const spec of ['x', 'x@1', 'x@a@1', 'x@1@', 'x@1@2@3', '@1@2', 'x@-1@2']) {
      expect(() => selectModels({ VERIFY_EXTRA_MODELS: spec }), spec).toThrow(
        'VERIFY_EXTRA_MODELS',
      );
    }
    expect(() =>
      selectModels({ VERIFY_EXTRA_MODELS: 'jp.anthropic.claude-sonnet-4-6@1@2' }),
    ).toThrow('すでに一覧にあります');
  });
});
