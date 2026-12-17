/**
 * AI の出力を、プログラムで決められる範囲で整える（純粋な関数だけ。外部 API も DB も呼ばない）。
 * 本番（planner.ts）とモデル比較（scripts/verify）が、同じ関数を使う。
 *
 * 整えるのは「狭める向き」だけ：値を消す（null にする）・固有の場所の印を false にする。
 * 文字列を足したり、false を true にしたりはしない（AI が書いていないことを、プログラムが作らない）。
 */
import type { ErrandPatch, Interpretation } from './prompts.js';

/** 場所の前に付く、位置の言葉。これ＋「の」で始まる場所は、その名前だけでは1か所に決まらない */
const VAGUE_PREFIX = /^(駅前|駅近く|近所|近く|最寄り|最寄|いつも|行きつけ|家の近く|自宅の近く)の/;

/** その語だけでは、どこの店・施設かが決まらない一般名詞（広げすぎると、実名を候補の確認に回してしまうので短くする） */
const GENERIC_PLACES = new Set([
  '歯医者',
  '歯科',
  '内科',
  '病院',
  'クリニック',
  '薬局',
  '美容院',
  '美容室',
  'カフェ',
  '喫茶店',
  '会社',
  '職場',
  '駅',
  '最寄り駅',
  '最寄駅',
  '保育園',
  '幼稚園',
  '学校',
  '銀行',
  '郵便局',
  'スーパー',
  'コンビニ',
]);

/**
 * 場所の名前が、その名前だけでは地図の1か所に決まらない呼び方か。
 * 「駅前の内科」「近所のスーパー」（位置の言葉＋の＋語）と、「歯医者」「駅」（一般名詞だけ）が当たる。
 * 「駅前歯科クリニック」「渋谷駅前のさくら歯科」のような実名は当たらない
 */
export function isVaguePlace(place: string): boolean {
  const name = place.replace(/\s/g, '');
  return VAGUE_PREFIX.test(name) || GENERIC_PLACES.has(name);
}

/** 固有の場所の印を、true → false の向きにだけ直す（false なら、場所の候補を出して選んでもらう＝安全側） */
const specificOf = (place: string | null, placeIsSpecific: boolean) =>
  placeIsSpecific && place !== null && !isVaguePlace(place);

/**
 * 読み取り・修正（AI①）の出力を整える：1か所に決まらない呼び方の場所を、固有の場所として扱わない。
 * 固有（true）のままだと、検索の先頭の結果を確認なしで使ってしまう
 */
export function normalizeInterpretation(intent: Interpretation): Interpretation {
  return {
    ...intent,
    errands: intent.errands.map((e) => ({
      ...e,
      placeIsSpecific: specificOf(e.place, e.placeIsSpecific),
    })),
  };
}

/** 差分の読み取りに渡した、用事のいまの値（時刻は HH:mm） */
export interface PatchTarget {
  place: string | null;
  startTime: string | null;
  endTime: string | null;
}

/**
 * 差分の読み取り（確認への自由入力の回答）の出力を整える：
 * 用事のいまの値と同じ場所・開始・終了は、回答から分かったことではないので、消す（AI が用事の値を写したもの）。
 * 残った場所には、読み取りと同じ「固有の場所」の検査を掛ける
 */
export function normalizePatch(errand: PatchTarget, patch: ErrandPatch): ErrandPatch {
  const fresh = <T>(value: T | null, current: T | null) => (value === current ? null : value);
  const place = fresh(patch.place, errand.place);
  return {
    place,
    placeIsSpecific: specificOf(place, patch.placeIsSpecific),
    startTime: fresh(patch.startTime, errand.startTime),
    endTime: fresh(patch.endTime, errand.endTime),
  };
}
