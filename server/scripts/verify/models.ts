/**
 * 比較するモデルの一覧。単価は USD／100万トークン（東京リージョン。キャッシュ・バッチの割引は考えない）。
 * 単価の出どころ：AWS Price List（東京、2026-12-16 発行の版で確認）。費用の見積もりと上限は、この表で計算する。
 * 単価が変わったら、この表を直してから流すこと。単価が東京のものなので、実行先も東京（REGION）に固定する。
 * 開発端末の利用者（infra/iam/schedule-app-cli-policy.json）が呼べるのは、Anthropic のモデルと、
 * 東京の amazon.nova-lite-v1:0 だけ。ほかのモデルを足すときは、ポリシーの変更（管理者の作業）が要る。
 * モデルごとの設定の差（ツールの強制・temperature など）は、本番と同じ表（src/agent/model-profiles.ts）から引く。
 */
export interface ModelEntry {
  id: string;
  label: string;
  /** USD / 100万トークン */
  price: { input: number; output: number };
  /** baseline＝基準（いまの本番）、candidate＝候補、reference＝参考 */
  role: 'baseline' | 'candidate' | 'reference';
}

/** 実行先のリージョン（単価表と合わせる。国内で処理する） */
export const REGION = 'ap-northeast-1';

export const MODELS: ModelEntry[] = [
  {
    id: 'jp.anthropic.claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    price: { input: 3.3, output: 16.5 },
    role: 'baseline',
  },
  {
    id: 'jp.anthropic.claude-haiku-5-5',
    label: 'Claude Haiku 5.5',
    price: { input: 0.11, output: 0.55 },
    role: 'candidate',
  },
  {
    id: 'amazon.nova-lite-v1:0',
    label: 'Amazon Nova Lite',
    price: { input: 0.072, output: 0.288 },
    role: 'candidate',
  },
  {
    id: 'jp.anthropic.claude-haiku-4-5-20251001-v1:0',
    label: 'Claude Haiku 4.5',
    price: { input: 1.1, output: 5.5 },
    role: 'reference',
  },
];

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

/**
 * 実行するモデルを決める。
 * - VERIFY_MODELS=id1,id2：一覧（追加分を含む）にある ID だけに絞る
 * - VERIFY_EXTRA_MODELS='<id>@<入力単価>@<出力単価>'（カンマ区切り）：候補として足す
 * 書き方の誤りは、何も呼ぶ前にエラーにする。
 */
export function selectModels(env: {
  VERIFY_MODELS?: string;
  VERIFY_EXTRA_MODELS?: string;
}): ModelEntry[] {
  // 既定の一覧と、追加分どうしの重複を弾く
  const seen = new Set(MODELS.map((model) => model.id));
  const extra = list(env.VERIFY_EXTRA_MODELS).map((spec): ModelEntry => {
    const [id, input, output, ...rest] = spec.split('@');
    const price = { input: Number(input), output: Number(output) };
    const valid = (value: string | undefined, n: number) =>
      value !== undefined && value.trim() !== '' && Number.isFinite(n) && n >= 0;
    if (!id || rest.length > 0 || !valid(input, price.input) || !valid(output, price.output)) {
      throw new Error(
        `VERIFY_EXTRA_MODELS は <id>@<入力単価>@<出力単価> の形で指定してください：${spec}`,
      );
    }
    if (seen.has(id)) {
      throw new Error(`VERIFY_EXTRA_MODELS の ${id} は、すでに一覧にあります`);
    }
    seen.add(id);
    return { id, label: id, price, role: 'candidate' };
  });
  const all = [...MODELS, ...extra];
  const only = list(env.VERIFY_MODELS);
  const unknown = only.filter((id) => !all.some((model) => model.id === id));
  if (unknown.length > 0) {
    throw new Error(`VERIFY_MODELS に、一覧に無いモデルがあります：${unknown.join(', ')}`);
  }
  return only.length > 0 ? all.filter((model) => only.includes(model.id)) : all;
}
