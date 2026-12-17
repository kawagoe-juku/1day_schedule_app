/**
 * モデル比較の費用の計算と上限。
 * 呼び出しの前に「入力の見積もり＋出力の上限（maxTokens）」の額を確保し、応答の usage で精算する。
 * 確保できなければ、新しい呼び出しを始めない（上限を超えて使わない）。
 */
import type { ModelEntry } from './models.js';

export type CallKind = 'interpret' | 'decide' | 'patch';
export type CallCounts = Record<CallKind, number>;
type Price = ModelEntry['price'];

/**
 * 1回の呼び出しの想定トークン（見積もり用。実測で直す）。
 * 2026-12 の実測（Haiku 4.5、入力の平均）：指示を直す前は 読み取り 約 2500・判断 約 2100・差分 約 1200。
 * 例と項目の説明を足した版は 読み取り 約 4300・差分 約 2100。説明を削って指示を短くした版は
 * 読み取り 約 2800・判断 約 2200・差分 約 1300（絞り込みの 15 文例での実測）
 */
export const TOKEN_ESTIMATE: Record<CallKind, { inputTokens: number; outputTokens: number }> = {
  interpret: { inputTokens: 3500, outputTokens: 400 },
  decide: { inputTokens: 3500, outputTokens: 600 },
  patch: { inputTokens: 1500, outputTokens: 100 },
};

export const costUsd = (price: Price, usage: { inputTokens: number; outputTokens: number }) =>
  (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1_000_000;

/** 呼び出す前の見積もり（1モデルあたりの呼び出し数 × 想定トークン × 単価） */
export function estimate(models: ModelEntry[], counts: CallCounts) {
  const kinds = Object.keys(TOKEN_ESTIMATE) as CallKind[];
  const calls = kinds.reduce((sum, kind) => sum + counts[kind], 0);
  const tokens = (key: 'inputTokens' | 'outputTokens') =>
    kinds.reduce((sum, kind) => sum + counts[kind] * TOKEN_ESTIMATE[kind][key], 0);
  const usage = { inputTokens: tokens('inputTokens'), outputTokens: tokens('outputTokens') };
  const perModel = models.map((model) => ({
    id: model.id,
    calls,
    ...usage,
    usd: costUsd(model.price, usage),
  }));
  return { perModel, totalUsd: perModel.reduce((sum, model) => sum + model.usd, 0) };
}

/**
 * 分けた構成（読み取りと判断でモデルが違う）の、1計画あたりの見積もり（読み取り1回＋判断1回）。
 * 読み取りは read の単価、判断は decide の単価で出す
 */
export const estimateSplitPlan = (read: ModelEntry, decide: ModelEntry) =>
  costUsd(read.price, TOKEN_ESTIMATE.interpret) + costUsd(decide.price, TOKEN_ESTIMATE.decide);

export interface Budget {
  /** 1回分の額を確保する。上限を超えるなら null（呼び出しを始めない） */
  reserve(price: Price, estimatedInputTokens: number, maxTokens: number): number | null;
  /** 確保した額を、実際の額に置き換える。usage が返らなかった呼び出しは、確保した額のまま渡す */
  settle(reservedUsd: number, actualUsd: number): void;
  /** 使った額（確保中の分を含む） */
  spentUsd(): number;
}

export function createBudget(capUsd: number): Budget {
  let spent = 0;
  return {
    reserve(price, estimatedInputTokens, maxTokens) {
      const usd = costUsd(price, { inputTokens: estimatedInputTokens, outputTokens: maxTokens });
      // 浮動小数の誤差で、上限ちょうどを超過と数えない
      if (spent + usd > capUsd + 1e-9) return null;
      spent += usd;
      return usd;
    },
    settle(reservedUsd, actualUsd) {
      spent += actualUsd - reservedUsd;
    },
    spentUsd: () => spent,
  };
}
