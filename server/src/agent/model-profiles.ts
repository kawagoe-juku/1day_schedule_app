/**
 * モデル別の設定。ツール呼び出しの強制（toolChoice）と temperature の指定は、モデルによって受け付け方が違う。
 * 本番（createAi）と、モデルの比較（npm run verify:models）が同じ表を使う（計測した設定と本番の設定をずらさない）。
 */
export interface ModelProfile {
  /** ツール呼び出しの強制のしかた。tool＝名前を指定、any＝どれか必ず、auto＝任せる */
  toolChoice: 'tool' | 'any' | 'auto';
  /** null なら temperature を送らない */
  temperature: number | null;
  /** モデル固有の指定（Converse の additionalModelRequestFields にそのまま渡す）。無ければ送らない */
  additionalFields?: Record<string, unknown>;
}

export const DEFAULT_PROFILE: ModelProfile = { toolChoice: 'tool', temperature: 0 };

/** モデル ID ごとの、既定との差。載せるのは、実物で確かめたものだけ */
const PROFILES: Record<string, ModelProfile> = {};

/** モデル ID に対する設定。表に無いモデルは DEFAULT_PROFILE */
export const profileFor = (modelId: string): ModelProfile => PROFILES[modelId] ?? DEFAULT_PROFILE;
