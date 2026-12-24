/**
 * 計画の下書き（plan.draft）。途中経過と、作り直しに必要な情報を持つ。
 * ここにあるのは、下書きを書き換える規則だけ（外部 API も DB も呼ばない）：
 * 予定の仕分けとまとめ、予定の一覧、回答の反映、不足の判定と質問文、仮定での穴埋め、設定の変更での見直し。
 * 品目名・入力の原文・プロンプトは、下書きに入れない
 * （品目で店を探すときも、品目の文字は持たない。入力文（plan.input_text）の中の位置だけを持つ → DraftStop.itemAt）。
 */
import type { LatLng } from '../adapters/google-maps.js';
import { distanceMeters } from '../adapters/google-maps.js';
import { validationError } from '../errors.js';
import { clip } from './ai.js';
import type { Mode, Store } from './compose.js';
import type { PlanContext } from './context.js';
import type { Spot } from './lookup.js';
import { itemWord, placePhrasesIn, shopWordsIn } from './normalize.js';
import {
  STORE_LABEL,
  type ErrandPatch,
  type Interpretation,
  type StoreCategory,
} from './prompts.js';
import type { SlotId } from './slots.js';
import { atJst as atTime, jstDate, jstTime, MINUTE, toIso } from './time.js';

export const MAX_ERRANDS = 5;
export const MAX_STOPS = 5;
/** 質問（場所の候補を含む）の上限。予定の一覧は数えない */
export const MAX_QUESTIONS = 2;
/** 「いったん帰宅する」を選べる空きの長さ（分） */
export const GAP_MINUTES = 180;
/** 仮定で場所を決めるとき、自宅からこの距離までの結果を使う */
const ASSUME_WITHIN_METERS = 50_000;

const MISSING = ['place', 'start', 'end'] as const;
type Missing = (typeof MISSING)[number];
/** 仮定の文の書き出し（「（件名）」のあとに続く） */
const ASSUMED_LABEL: Record<Missing, string> = {
  place: 'の場所を',
  start: 'の開始を',
  end: 'の所要時間を',
};

/** その日の予定（カレンダー・ルーティン）。ref は c12（カレンダー）・r3（ルーティン）の形 */
export interface PlanEvent {
  ref: string;
  source: 'calendar' | 'routine';
  /** YYYY-MM-DD（日本時間） */
  date: string;
  title: string;
  place?: string;
  /** ISO 8601（日本時間） */
  start: string;
  end: string;
}

export interface DraftErrand {
  id: string;
  source: 'input' | 'calendar' | 'routine';
  /** 元の予定（PlanEvent.ref）。入力の用事にまとめた予定のときも入る */
  ref?: string;
  /** 予定をまとめる前の、入力の値（予定が使えなくなったときに戻す） */
  original?: Pick<DraftErrand, 'place' | 'specific' | 'start' | 'end'>;
  title: string;
  kind: 'meal' | 'party' | 'other';
  /** place＝その場所へ行く／home＝自宅で迎える／stay＝外出先で迎える */
  at: 'place' | 'home' | 'stay';
  /** 迎え方を、予定の一覧で選んでもらう（場所が空・オンラインの予定） */
  needsPlace?: boolean;
  /** 場所の文字列（入力・登録された値） */
  place?: string;
  /** 場所が固有の名称か（false なら、候補から選んでもらう） */
  specific: boolean;
  /** 検索で確定した場所 */
  spot?: Spot;
  start?: string;
  end?: string;
  /**
   * 利用者が答えた長さ（分。「1時間くらい」）。開始が決まっていない間だけ持ち、開始が決まったら、終了に直して消す。
   * 入るのは、出発の時刻から開始を決める用事の「何時ごろまでか」に、長さで答えたときだけ
   */
  minutes?: number;
  /** 仮定で埋めた項目 */
  assumed: Missing[];
  /**
   * 開始・終了は、家を出る時刻（Draft.shoppingTime）から計算したもの（「9時に家を出て病院に行く」）。
   * 作り直すたびに計算し直す。開始の時刻を指定されたら消す（ふつうの用事に戻る）
   */
  fromDeparture?: true;
  /**
   * fromDeparture の用事で、終了は利用者が書いた時刻（「12時まで」）。出発から開始を決め直しても、動かさない
   * （無ければ、開始に合わせて、所要時間を保って動かす）
   */
  endFixed?: true;
  selected: boolean;
}

export interface DraftStop {
  id: string;
  category: StoreCategory;
  chain?: string;
  /**
   * 店を探す言葉（「本屋」）。入力文・修正の文から取り出した、店の言葉（漢字・カタカナ・数字だけ）。
   * 店の種類の一覧に無い店（other）で、チェーン名が無い立寄りにだけ付く。
   * 検索語と、注意の文・一覧の呼び名にだけ使う（AI への入力には足さない）。無ければ、探さない（以前の下書きにも無い）。
   * 品目（買う物）は、ここに入れない（品目は保存しない決まり）
   */
  word?: string;
  /**
   * 店を探す言葉にする品目の、入力文（plan.input_text）の中の位置（「何か甘いものを買いたい」の「甘いもの」）。
   * 品目の文字は持たない。入力文にそのまま書かれた品目が 1 つだけのときに付く（メモから読み取った品目・
   * 修正の文だけにある品目には付かない）。使うたびに入力文から切り出して確かめ直す（searchWordOf）。
   * 検索語にだけ使い、注意の文・呼び名・AI への入力には出さない
   */
  itemAt?: { start: number; length: number };
  perishable: boolean;
  /** 入力文に書かれた、前後の指定（「その前に」＝before、「帰りに」＝after）。無ければ、書かれていない（以前の下書きにも無い） */
  timing?: 'before' | 'after';
  /**
   * 前後の指定（timing）が指す用事の ID（「歯医者のあと」の歯医者）。無ければ、どの用事かは書かれていない。
   * 使うときに、その用事が選ばれているか・場所へ行く用事かを見る（外れていれば、指定なしとして扱う）
   */
  timingErrandId?: string;
  selected: boolean;
  /** 選んだ店（先頭）と替えの候補、置く場所 */
  options?: Store[];
  anchor?: string;
  when?: 'before' | 'after';
  /**
   * 組み立てで、営業時間のために、決めた「前」（when）から「後」に回された（実際には、後に寄る計画になった）。
   * when は決めたときのまま持つ（店と判断をそのまま使う作り直しで、同じ組み立てになるように）。
   * 付いている立寄りの置き場所は、次の修正では引き継がない。組み立てのたびに付け直す（以前の下書きには無い）
   */
  movedLater?: true;
  /**
   * 入力文・修正の文に書かれた、場所の指定（「家の近くの花屋にして」）。'home'（自宅の近く）、または用事の ID
   * （その用事の近く）。持つのは地点の印だけ（文・品目の文字は持たない）。無ければ、指定なし（以前の下書きにも無い）。
   * 次の修正でも守る（別の指定で替わる・否定で消える・立寄りを外すと消える）。「外して足す」では写さない。
   * 使うときに、その用事が、場所へ行く用事の最初か最後かを見る（違えば、指定なしとして扱う。値は残す）
   */
  near?: string;
  /** 場所の指定の地点に寄れる店が無かった注意の文（placementNote と同じく、店をそのまま使う作り直しでも出す） */
  nearNote?: string;
  /** 選んだ店の営業時間を確かめられなかった（計画に入れたら、注意で確認を促す） */
  hoursUnknown?: boolean;
  /**
   * 置き方についての注意の文（生鮮品の注意、指定の前後・指す用事の前後に置けなかった注意）。
   * 店と判断をそのまま使う作り直し（ほかの立寄りの削除）でも、同じ注意を出すために持つ
   */
  placementNote?: string;
}

export interface Pending {
  kind: 'selection' | 'place' | 'question';
  question: string;
  errandId?: string;
  missing?: Missing[];
  /** 場所の候補（id は p1, p2…） */
  options?: (Spot & { id: string })[];
}

export interface Draft {
  /** 版数。保存のたびに +1。確認の番号と、同時更新の検出に使う */
  rev: number;
  /** ID の採番。消した ID は再利用しない */
  nextId: number;
  date: string;
  mode: Mode;
  errands: DraftErrand[];
  stops: DraftStop[];
  /** 「いったん帰宅する」を選んだ空き（前の用事の ID） */
  homeBetween: string[];
  /**
   * 家を出る時刻（HH:mm。読み取りの departureTime）。使うのは、買い物だけの外出と、
   * 出発から開始を決める用事（floatingErrand）があるとき。項目名は、保存済みの下書きに合わせて、以前のまま
   */
  shoppingTime?: string;
  /** AI が読み取りで書いた仮定の文（不足を埋めた仮定は、用事の assumed から作る） */
  assumptions: string[];
  slots?: { slot: SlotId; decision: string }[];
  /** 作り始めたときに、カレンダーの予定を取得できなかった（注意に出す） */
  calendarFailed?: boolean;
  pending?: Pending;
}

export const hhmm = (iso: string) => jstTime(new Date(iso));
const plus = (iso: string, minutes: number) => toIso(new Date(Date.parse(iso) + minutes * MINUTE));
// 「Meeting Room」「Teamsビル」のような実在の場所に当たらないよう、サービス名は絞って書く
const ONLINE =
  /https?:|www\.|zoom|microsoft teams|teams(会議|ミーティング)|^teams$|google meet|meet\.google|webex|オンライン|リモート|ウェブ会議|web会議/i;

/**
 * 終了の日時。開始より前なら翌日（日をまたぐ用事）。
 * 開始と同じ、または翌日にすると 12 時間を超えるものは、読み違いとして「終了なし」にする
 */
function endAt(date: string, time: string, start?: string): string | undefined {
  const iso = atTime(date, time);
  if (!start || Date.parse(iso) > Date.parse(start)) return iso;
  const nextDay = plus(iso, 24 * 60);
  return Date.parse(nextDay) - Date.parse(start) <= 12 * 60 * MINUTE ? nextDay : undefined;
}

/** 開始の順（開始の無いものは最後） */
const byStart = (a: DraftErrand, b: DraftErrand) =>
  (a.start ? Date.parse(a.start) : Infinity) - (b.start ? Date.parse(b.start) : Infinity);
export const selectedErrands = (draft: Draft) =>
  draft.errands.filter((e) => e.selected).sort(byStart);
export const selectedStops = (draft: Draft) => draft.stops.filter((s) => s.selected);
/** 一覧・質問で使う、仮の終了（終了が無ければ 60 分） */
const endOf = (errand: DraftErrand) => errand.end ?? (errand.start && plus(errand.start, 60));

/** 読み取った用事の、場所と時刻 */
function inputValues(date: string, e: Interpretation['errands'][number]) {
  const start = e.startTime ? atTime(date, e.startTime) : undefined;
  return {
    place: e.place ?? undefined,
    specific: e.placeIsSpecific,
    start,
    end: e.endTime ? endAt(date, e.endTime, start) : undefined,
  };
}

/** 予定の場所。オンライン会議（URL・サービス名）は「場所なし」にし、それ以外は AI の文と同じように整える */
export const eventPlace = (place?: string) =>
  (place && !ONLINE.test(place) && clip(place, 100)) || undefined;

/**
 * 読み取りの timingRef（どの用事の前後か）を、用事の ID にする。分からなければ undefined。
 * 番号（"1"、"2"…）は ids（読み取りの errands と同じ並びの ID。使わないものは空文字）から、
 * ID の形（"e1" など）は known（下書きにある用事の ID）にあるものだけを使う
 */
export function refToErrandId(
  ref: string | null,
  ids: readonly string[],
  known: ReadonlySet<string>,
): string | undefined {
  if (!ref) return undefined;
  if (/^\d+$/.test(ref)) return ids[Number(ref) - 1] || undefined;
  return known.has(ref) ? ref : undefined;
}

/**
 * 読み取り（AI①）の結果と、その日の予定から、下書きを作る。
 * 入力と同じ予定（sameAs）は入力の用事にまとめ、残りの予定は用事として並べる
 */
export function createDraft(
  intent: Interpretation,
  events: PlanEvent[],
  now: Date,
  inputText = '',
): Draft {
  const date = jstDate(intent.date === 'tomorrow' ? new Date(now.getTime() + 24 * 3600_000) : now);
  const today = events.filter((e) => e.date === date);
  let nextId = 1;
  const merged = new Set<string>();

  const errands: DraftErrand[] = intent.errands.map((e) => {
    const own = inputValues(date, e);
    const event = today.find((x) => x.ref === e.sameAs && !merged.has(x.ref));
    if (event) merged.add(event.ref);
    // まとめるとき：時刻は予定のもの。場所は、入力が固有の名称ならそれ、そうでなければ予定のもの
    const place = eventPlace(event?.place);
    const usesEventPlace = !(own.place && own.specific) && place !== undefined;
    return {
      id: `e${nextId++}`,
      source: 'input',
      title: e.title,
      kind: e.kind,
      at: 'place',
      ...own,
      ...(event && {
        ref: event.ref,
        original: own,
        start: event.start,
        end: event.end,
        ...(usesEventPlace && { place, specific: true }),
      }),
      assumed: [],
      selected: true,
    };
  });
  for (const event of today.filter((x) => !merged.has(x.ref))) {
    const place = eventPlace(event.place);
    errands.push({
      id: `e${nextId++}`,
      source: event.source,
      ref: event.ref,
      title: clip(event.title, 40) || '予定',
      kind: 'other',
      at: place ? 'place' : 'home',
      ...(place ? { place } : { needsPlace: true }),
      specific: true,
      start: event.start,
      end: event.end,
      assumed: [],
      // 当日の、すでに終わった予定は、初期値で選ばない
      selected: Date.parse(event.end) > now.getTime(),
    });
  }
  // 立寄りの前後の指定が指す用事：読み取りの errands と同じ並び（errands の先頭から）の ID で決める
  const inputIds = errands.slice(0, intent.errands.length).map((e) => e.id);
  const target = (s: Interpretation['stops'][number]) =>
    s.timing ? refToErrandId(s.timingRef, inputIds, new Set(inputIds)) : undefined;
  // 選べるのは5件まで（いま入力した用事を先に数え、残りを開始の早い順に）
  errands
    .filter((e) => e.selected)
    .sort((a, b) => Number(b.source === 'input') - Number(a.source === 'input') || byStart(a, b))
    .slice(MAX_ERRANDS)
    .forEach((e) => (e.selected = false));

  const draft: Draft = {
    rev: 0,
    date,
    mode: intent.mode ?? 'train',
    errands,
    stops: intent.stops.map((s, index) => {
      const timingErrandId = target(s);
      return {
        id: `s${nextId++}`,
        category: s.category,
        chain: s.chain ?? undefined,
        ...stopSearch(s, intent, inputText),
        perishable: s.perishable,
        ...(s.timing && { timing: s.timing }),
        ...(timingErrandId && { timingErrandId }),
        selected: index < MAX_STOPS,
      };
    }),
    nextId,
    homeBetween: [],
    shoppingTime: intent.departureTime ?? undefined,
    assumptions: intent.assumptions,
  };
  // 入力文に書かれた、立寄りの場所の指定（「帰りに家の近くのドラッグストアに寄る」）
  // 最初の生成では、否定は読まないだけ（指定を付けない）
  setPlaceHints(draft, { set: placeHints(inputText, draft).set });
  return draft;
}

/** 予定の一覧を出すか：用事が2件以上／立寄りが6件以上／迎え方を選ぶ予定がある */
export const needsSelection = (draft: Draft) =>
  draft.errands.filter((e) => e.selected).length >= 2 ||
  draft.stops.length > MAX_STOPS ||
  draft.errands.some((e) => e.selected && e.needsPlace);

export interface SelectionAnswer {
  selectedIds: string[];
  places?: { id: string; at: 'home' | 'stay' | 'place'; text?: string }[];
  homeBetween?: string[];
}

/** 「いったん帰宅する」の指定のうち、空き（終了から次の開始まで3時間以上）に合うものだけを残す */
function validGaps(draft: Draft, ids: readonly string[]): string[] {
  const sorted = selectedErrands(draft);
  return [...new Set(ids)].filter((id) => {
    const index = sorted.findIndex((e) => e.id === id);
    const end = sorted[index] && endOf(sorted[index]);
    const next = sorted[index + 1]?.start;
    return end && next && Date.parse(next) - Date.parse(end) >= GAP_MINUTES * MINUTE;
  });
}

/** 予定の一覧への回答を反映する。一覧に無い ID・件数の違反は 400 */
export function applySelection(draft: Draft, answer: SelectionAnswer): void {
  const fail = (field: string, message: string) => validationError([{ field, message }]);
  const known = new Set([...draft.errands, ...draft.stops].map((x) => x.id));
  const ids = new Set(answer.selectedIds);
  if ([...ids].some((id) => !known.has(id))) throw fail('selectedIds', '一覧に無い ID です');
  for (const item of [...draft.errands, ...draft.stops]) item.selected = ids.has(item.id);
  const errands = draft.errands.filter((e) => e.selected);
  if (errands.length > MAX_ERRANDS) {
    throw fail('selectedIds', `用事は${MAX_ERRANDS}件まで選べます`);
  }
  if (selectedStops(draft).length > MAX_STOPS) {
    throw fail('selectedIds', `立寄りは${MAX_STOPS}件まで選べます`);
  }
  if (ids.size === 0) throw fail('selectedIds', '用事か立寄りを1件以上選んでください');

  // 迎え方（指定が無ければ「自宅で」）
  const places = answer.places ?? [];
  if (places.some((p) => !draft.errands.some((e) => e.id === p.id && e.needsPlace))) {
    throw fail('places', '迎え方を選べない予定です');
  }
  for (const errand of draft.errands.filter((e) => e.needsPlace)) {
    const choice = places.find((p) => p.id === errand.id);
    if (choice?.at === 'place' && !choice.text?.trim()) {
      throw fail('places', '場所を入力してください');
    }
    errand.at = choice?.at ?? 'home';
    errand.place = choice?.at === 'place' ? clip(choice.text ?? '', 100) : undefined;
    delete errand.needsPlace;
  }
  draft.homeBetween = validGaps(draft, answer.homeBetween ?? []);
}

/**
 * 確認への自由入力（AI①の差分）を、用事に反映する。場所が変われば、確定した場所を捨てる。
 * 予定にまとめた用事では、戻すときの値（original）も同じように書き換える
 */
export function applyPatch(draft: Draft, errandId: string, patch: ErrandPatch): void {
  const errand = draft.errands.find((e) => e.id === errandId);
  if (!errand) return;
  const changes: Partial<DraftErrand> = {};
  if (patch.place && patch.place !== errand.place) {
    Object.assign(changes, { place: patch.place, specific: patch.placeIsSpecific });
    delete errand.spot;
    // 「自宅で迎える」「外出先で迎える」にしていた用事も、その場所を検索し直す
    if (!errand.needsPlace) errand.at = 'place';
  }
  // 修正では、変えていない値もそのまま返ってくる。同じ値は、変更として扱わない
  const newStart = patch.startTime ? atTime(draft.date, patch.startTime) : errand.start;
  if (newStart !== errand.start) changes.start = newStart;
  const start = newStart;
  // 開始だけが変わったとき（終了の指定が無い、または AI が元の終了をそのまま返した）は、所要時間を保つ。
  // 「終了はそのまま」という指示とは区別できないので、その場合も終了は動く
  const moved =
    changes.start &&
    errand.start &&
    errand.end &&
    (!patch.endTime || patch.endTime === hhmm(errand.end));
  // 開始が未定でも、答えた終了は残す
  const newEnd = moved
    ? plus(start!, (Date.parse(errand.end!) - Date.parse(errand.start!)) / MINUTE)
    : (patch.endTime && endAt(draft.date, patch.endTime, start)) || errand.end;
  if (newEnd !== errand.end) changes.end = newEnd;
  Object.assign(errand, changes);
  // 出発の時刻から決める用事に、終了の時刻を指定されたら、その終了は動かさない。
  // 計算してあった終了と同じ時刻でも、指定されたら固定する（値が変わったかではなく、指定を受けたかで決める）
  const endGiven =
    !moved && !!patch.endTime && endAt(draft.date, patch.endTime, start) !== undefined;
  if (errand.fromDeparture && endGiven) errand.endFixed = true;
  // 開始を指定されたら（計算した開始と同じ時刻でも）、出発の時刻から決める用事ではなくなる
  if (patch.startTime) {
    delete errand.fromDeparture;
    delete errand.endFixed;
  }
  if (errand.original) Object.assign(errand.original, changes);
  // 開始が終了より後になったら、終了は聞き直す
  const reversed = errand.start && errand.end && Date.parse(errand.end) <= Date.parse(errand.start);
  if (reversed) {
    delete errand.end;
    delete errand.endFixed;
  }
  // 変えた項目（と、聞き直す終了）は、仮定ではなくなる。開始に合わせて動かしただけの終了は、仮定のまま
  // 指定された終了（同じ時刻でも）は、仮定ではない
  const cleared = MISSING.filter(
    (m) =>
      (m in changes && !(m === 'end' && moved)) ||
      (m === 'end' && (reversed || errand.endFixed === true)),
  );
  errand.assumed = errand.assumed.filter((m) => !cleared.includes(m));
}

/**
 * 読み取りの出力の、内部の項目名（利用者に見せる文に出てはいけない語）。
 * 項目名の書き方（小文字で始まる）のときだけ当てる（店名の「Bus Stop」「Chain店」は、当てない）
 */
const INTERNAL_WORD =
  /\b(?:stops?|errands?|category|chain|timing|timingRef|departureTime|placeIsSpecific|startTime|endTime|items|removedIds|sameAs|perishable|assumptions|null)\b/;
/**
 * 出発地が「書かれていない」ことを言う節（「出発地の記載がないため、自宅から出発すると仮定しました」）。
 * 「出発地」と同じ節（読点・句点まで）の中の否定だけを見る（ほかの節の「出発時刻の指定はありません」は、見ない）
 */
const NOT_GIVEN = /出発地[^、。,.\n]{0,15}?(?:ない|無い|なし|無し|ありません)/;
/** 出発地の指定（「横浜から成田空港へ」）を、AI が仮定に書いたときの、決まった文 */
export const ORIGIN_NOTE = '出発地の指定には対応していません。自宅から出発する計画です';

/**
 * AI が読み取りで書いた仮定の文を、画面に出す前に整える（AI への指示は変えない）：
 * - 内部の項目名（stops、errands など）を含む文は捨てる（「stops に入れました」）
 * - 「場所」と「未設定」を含む文は捨てる（「場所は未設定にしました」。計画ができた時点で、場所へ行く用事の場所は
 *   すべて決まっている（決まらない用事は外れる）ので、事実と合わない）。場所のことでない文
 *   （「移動手段が未設定のため、電車と仮定しました」）は、残す
 * - 「出発地」を含む文は、決まった文に置き換える（出発は、いつも自宅。AI がこの語を書いたときだけ働く）。
 *   出発地が書かれていないことを言う文（「記載がない」「指定がない」「書かれていない」「なし」）は、
 *   利用者が出発地を指定していないので、置き換えずに残す
 * ほかの文は、そのまま残す。同じ文は 1 つにまとめる
 */
export function cleanAssumptions(texts: readonly string[]): string[] {
  const cleaned = texts.flatMap((text) => {
    const plain = text.normalize('NFKC');
    if (INTERNAL_WORD.test(plain)) return [];
    if (plain.includes('未設定') && plain.includes('場所')) return [];
    return [plain.includes('出発地') && !NOT_GIVEN.test(plain) ? ORIGIN_NOTE : text];
  });
  return [...new Set(cleaned)];
}

/**
 * 仮定の文：AI が読み取りで書いたものと、不足を仮定で埋めた用事のもの（用事のいまの値から作る）。
 * placed は、完成した計画に入った立寄りの、店の名前（立寄りの ID → 行動項目の店の名前）。
 * 渡したときだけ、言葉で探して入れた立寄りの文を出す（下書きの第一候補ではなく、実際に入った店の名前を使う）
 */
export const assumptionsOf = (draft: Draft, placed?: ReadonlyMap<string, string>): string[] => [
  // 以前の形の下書き（プログラムの文も draft.assumptions に入っている）と重ならないよう、同じ文は1つにする
  ...new Set([
    ...cleanAssumptions(draft.assumptions),
    ...selectedErrands(draft).flatMap((e) =>
      e.assumed.flatMap((m) => {
        const value =
          m === 'place'
            ? e.spot && `「${e.spot.name}」`
            : m === 'start'
              ? e.start && ` ${hhmm(e.start)} `
              : e.start && e.end && ` ${(Date.parse(e.end) - Date.parse(e.start)) / MINUTE} 分`;
        return value ? [`「${e.title}」${ASSUMED_LABEL[m]}${value}と仮定しました`] : [];
      }),
    ),
    // 地名だけの場所を、確認なしで使った（位置は、その地域の代表点。駅から離れていることがある）
    ...selectedErrands(draft).flatMap((e) =>
      e.spot?.area && !e.assumed.includes('place')
        ? [`「${e.title}」の場所は「${e.spot.name}」の中心付近として計画しました`]
        : [],
    ),
    // 店の種類の一覧に無い店を、書かれた言葉で探して入れた（種類で絞っていないので、思った店と違うことがある）。
    // 品目で探したときは、品目を出さない（どの立寄りかは、入れた店の名前で分かるようにする）
    ...selectedStops(draft).flatMap((s) => {
      const name = placed?.get(s.id);
      if (!name || s.chain || s.category !== 'other') return [];
      if (s.word) return [`「${s.word}」は、近くの店を探して計画に入れました`];
      return s.itemAt
        ? [
            `種類の決まらない買い物は、書かれた言葉で近くの店を探して、「${name}」を計画に入れました`,
          ]
        : [];
    }),
    // 場所の指定のとおりの地点に置いた（指定が効いたかどうかを、店の住所を見なくても分かるようにする）。
    // 向きを守れないまま指定の地点に置いたとき（「寄れる店が見つからなかった」の注意が出ている）は、出さない
    ...selectedStops(draft).flatMap((s) =>
      placed?.has(s.id) && s.near && s.near === s.anchor && !s.nearNote
        ? [`「${stopLabel(s)}」は、ご指定のとおり、${nearLabel(draft, s.near)}の近くの店にしました`]
        : [],
    ),
  ]),
];

/** 用事・立寄りを下書きから外す（修正での取りやめ、項目の削除）。その用事について AI が書いた仮定も消す */
export function removeFromDraft(draft: Draft, ids: ReadonlySet<string>): void {
  const titles = draft.errands.filter((e) => ids.has(e.id)).map((e) => `「${e.title}」`);
  draft.errands = draft.errands.filter((e) => !ids.has(e.id));
  draft.stops = draft.stops.filter((s) => !ids.has(s.id));
  // 外した用事を指していた「どの用事の前後か」は消す（前後の向きだけが残る）
  for (const stop of draft.stops) {
    if (stop.timingErrandId && ids.has(stop.timingErrandId)) delete stop.timingErrandId;
  }
  draft.homeBetween = draft.homeBetween.filter((id) => !ids.has(id));
  draft.assumptions = draft.assumptions.filter((text) => !titles.some((t) => text.includes(t)));
}

/**
 * 修正（AI①）の結果を反映する。ID のあるものは下書きの用事・立寄りを書き換え、ID の無いものは足し、
 * removedIds のものは外す。返されなかったものは、そのまま残す。
 * 戻り値は、注意と、intent.stops と同じ並びの立寄りの ID（外したものは空文字）と、場所の指定の否定
 * （「本屋は家の近くでなくていい」）で否定された地点（avoided）
 */
export function applyRevision(
  draft: Draft,
  intent: Interpretation,
  instruction = '',
  inputText = '',
): { warnings: string[]; stopIds: string[]; avoided: Map<string, string> } {
  const removed = new Set(intent.removedIds);
  // 立寄りの入れ替え（1 件外して、1 件足す）：外した立寄りの置き場所（anchor・when）を、足した立寄りに写す
  // （「本屋に寄らず花屋に寄る」を、読み取りが「本屋を外して、花屋を足す」と返したとき）。
  // 外した立寄り・足した立寄りが、ちょうど 1 件ずつのときだけ（どれと入れ替えたかを、決められるとき）。
  // 入れ替えでない「外す・足す」（本屋をやめて、牛乳を足す）にも当たるので、前後の指定（timing・timingErrandId）は
  // 写さない（書かれていない指定を、「指定」として残さない）。置き場所は、使う側（planner.ts の keepsPlace）が
  // 確かめてから使う（生鮮品は、帰宅の近くでなければ引き継がない）
  const dropped = draft.stops.filter((s) => s.selected && removed.has(s.id));
  const addedStops = intent.stops.filter(
    (s) => !(s.id && removed.has(s.id)) && !draft.stops.some((x) => x.selected && x.id === s.id),
  );
  const swapped = dropped.length === 1 && addedStops.length === 1 ? dropped[0] : undefined;
  removeFromDraft(draft, removed);
  // intent.errands と同じ並びで、今回新しく足した用事の ID（既存の用事・取りやめたものは空文字）。
  // 立寄りの timingRef の番号は、新しく足した用事を指すときだけ使う。修正で返ってくるのは変える用事だけなので、
  // 既存の用事を番号で指されても、どの用事か決められない（既存の用事は、ID（e2 など）で指す）
  const addedIds: string[] = [];
  for (const e of intent.errands) {
    if (e.id && removed.has(e.id)) {
      addedIds.push('');
      continue;
    }
    const existing = draft.errands.find((x) => x.selected && x.id === e.id);
    if (existing) {
      // 予定（カレンダー・ルーティン）の件名は、利用者が登録したものを保つ
      if (existing.source === 'input') Object.assign(existing, { title: e.title, kind: e.kind });
      applyPatch(draft, existing.id, e);
      addedIds.push('');
    } else {
      const id = `e${draft.nextId++}`;
      addedIds.push(id);
      draft.errands.push({
        id,
        source: 'input',
        title: e.title,
        kind: e.kind,
        at: 'place',
        ...inputValues(draft.date, e),
        assumed: [],
        selected: true,
      });
    }
  }
  const known = new Set(draft.errands.map((e) => e.id));
  const shops = revisedWords(draft, intent, instruction);
  const stopIds = intent.stops.map((s) => {
    if (s.id && removed.has(s.id)) return '';
    // 前後の指定と、それが指す用事は、AI が返したときだけ書き換える（null は「変えない」。修正で消すことはできない）。
    // 例外：前後の向きが変わったのに、指す用事が返らなかった（用事に直せなかった）ときは、前に指していた用事を消す
    // （「打ち合わせの前に」→「帰りに寄る」で、打ち合わせの後に置かない。向きだけが残る）
    const timingErrandId = refToErrandId(s.timingRef, addedIds, known);
    const values = {
      category: s.category,
      chain: s.chain ?? undefined,
      perishable: s.perishable,
      ...(s.timing && { timing: s.timing }),
      ...(timingErrandId && { timingErrandId }),
    };
    const existing = draft.stops.find((x) => x.selected && x.id === s.id);
    const turned =
      existing?.timing !== undefined && s.timing !== null && s.timing !== existing.timing;
    if (existing && turned && !timingErrandId) delete existing.timingErrandId;
    // この修正で前後の指定（向き・指す用事）が変わるか。変わったら、前の置き場所は引き継がない
    const placed = existing && [existing.timing, existing.timingErrandId].join();
    const stop: DraftStop = existing
      ? Object.assign(existing, values)
      : { id: `s${draft.nextId++}`, ...values, selected: true };
    if (!existing) draft.stops.push(stop);
    // 入れ替えで足した立寄り：AI が前後を返さなかったときは、外した立寄りの置き場所を写す
    // （AI が前後を返したときは、その指定を使い、置き場所は写さない）。
    // 外した立寄りが、指定どおりに置けていなかったとき（指定と違う前後に置いた・組み立てで後に回された）は、
    // 写さない（足した立寄りには指定が無いので、写すと、置けなかった置き場所に固定してしまう）
    if (!existing && swapped && s === addedStops[0] && !s.timing) {
      const { anchor, when } = swapped;
      const met = !(swapped.timing && swapped.timing !== when) && !swapped.movedLater;
      if (anchor && when && met) Object.assign(stop, { anchor, when });
    }
    // 探す言葉：一覧に無い店（other・チェーン名なし）だけ。修正の文から店の言葉が決まれば替え、
    // 決まらなければ、前のまま。一覧にある種類・チェーン名ありになったら、消す。
    // 品目の位置（itemAt）は、修正では付けない（修正の文は保存しないので、位置で持てない）。
    // AI が返した品目が、位置の指す品目と違うときは、消す
    const word = shops.words.get(s);
    if (word) {
      stop.word = word;
      delete stop.itemAt;
    } else if (!unlisted(s)) {
      delete stop.word;
      delete stop.itemAt;
    } else if (
      stop.itemAt &&
      s.items.length > 0 &&
      !(s.items.length === 1 && sameItemAt(stop.itemAt, inputText, s.items[0]!))
    ) {
      delete stop.itemAt;
    }
    // 前後の指定が無い立寄りに、指す用事だけを持たせない
    if (!stop.timing) delete stop.timingErrandId;
    if (existing && placed !== [stop.timing, stop.timingErrandId].join()) {
      delete stop.anchor;
      delete stop.when;
    }
    return stop.id;
  });
  draft.mode = intent.mode ?? draft.mode;
  if (intent.departureTime) draft.shoppingTime = intent.departureTime;
  draft.assumptions = [...new Set([...draft.assumptions, ...intent.assumptions])];

  draft.homeBetween = validGaps(draft, draft.homeBetween);

  // 5件を超えたら、開始の早い順（立寄りは下書きの順）に5件を残す
  const cut = [
    ...selectedErrands(draft).slice(MAX_ERRANDS),
    ...selectedStops(draft).slice(MAX_STOPS),
  ];
  for (const item of cut) item.selected = false;
  // 修正の文に書かれた、立寄りの場所の指定（「家の近くの花屋にして」）。新しい指定で替え、否定で消す。
  // 「外して足す」で足した立寄りには、外した立寄りの指定を写さない（書かれていない指定を、指定として残さない）
  const hints = placeHints(instruction, draft, {
    revision: true,
    touched: stopIds.filter((id) => id !== ''),
  });
  setPlaceHints(draft, hints);
  const warnings = [
    // 場所の指定が書かれているのに、どの立寄りのことかを決められなかった
    ...hints.unbound.map(
      (place) =>
        `場所の指定（${place}）は、どの立寄りのことか読み取れなかったため、反映していません`,
    ),
    // 修正の文に店の言葉があるのに、どの立寄りの店を替えるのかを決められなかった
    ...shops.kept.map((word) => `店の変更を読み取れなかったため、「${word}」のまま計画しました`),
    ...(cut.length > 0
      ? [
          `用事は${MAX_ERRANDS}件、立寄りは${MAX_STOPS}件までのため、${cut.length}件を計画から外しました`,
        ]
      : []),
  ];
  // 否定された地点（立寄りの ID → 地点）。この修正の 1 回だけ、その地点の候補を外して選ばせる（下書きには持たない）
  return { warnings, stopIds, avoided: hints.cleared };
}

/** 場所の候補から選んだ回答を反映する。候補に無い ID は 400 */
export function applyPlaceChoice(draft: Draft, optionId: string, home: LatLng): void {
  const option = draft.pending?.options?.find((o) => o.id === optionId);
  const errand = draft.errands.find((e) => e.id === draft.pending?.errandId);
  if (!option || !errand) {
    throw validationError([{ field: 'selectedIds', message: '候補に無い ID です' }]);
  }
  const { placeId, name, address, location } = option;
  setSpot(errand, { placeId, name, address, location }, home);
}

/** 自宅から 100m 以内の場所は、自宅で迎える用事として扱う */
export function setSpot(errand: DraftErrand, spot: Spot, home: LatLng): void {
  errand.spot = spot;
  if (distanceMeters(home, spot.location) <= 100) errand.at = 'home';
}

/**
 * 出発の時刻から開始を決める用事（無ければ undefined）：家を出る時刻の指定（shoppingTime）があり、
 * 場所へ行く用事のうち「開始が無い、または前回も出発から決めた（fromDeparture）」ものがちょうど1件で、
 * ほかの選ばれた用事が、すべて出発の時刻より後に始まる（仮定で置いた開始は、数えない）か、
 * 場所へ行かない用事で、出発の時刻までに終わる（自宅で迎える朝食など）。
 * 当てはまらなければ、いままでどおり（開始の無い用事は質問し、開始のある用事へは逆算する）
 */
export function floatingErrand(draft: Draft): DraftErrand | undefined {
  if (!draft.shoppingTime) return undefined;
  const errands = selectedErrands(draft);
  const open = errands.filter((e) => e.at === 'place' && (!e.start || e.fromDeparture));
  const [floating] = open;
  if (!floating || open.length !== 1) return undefined;
  const departure = Date.parse(atTime(draft.date, draft.shoppingTime));
  // ほかの用事の開始は、利用者が決めた時刻で、出発より後。仮定で置いた開始が残っている間は、出発を固定しない
  // （時刻の無い用事を足して固定をやめた計画が、次の作り直しで、その仮定の開始によって固定に戻らないように）
  const later = (e: DraftErrand) =>
    e.start !== undefined && Date.parse(e.start) > departure && !e.assumed.includes('start');
  // 場所へ行かない用事（自宅で迎える朝食など）が、家を出る時刻までに終わるなら、妨げにしない。
  // 終了が無ければ、食事・飲み会だけ、既定の長さで見る（それ以外は、分からないので妨げにする）
  const doneAtHome = (e: DraftErrand) => {
    if (e.at === 'place' || e.start === undefined || e.assumed.includes('start')) return false;
    const minutes = DURATION[e.kind];
    const end = e.end ?? (minutes ? plus(e.start, minutes) : undefined);
    return end !== undefined && Date.parse(end) <= departure;
  };
  return errands.every((e) => e === floating || later(e) || doneAtHome(e)) ? floating : undefined;
}

/** 所要時間の既定（分）：食事 60 分・飲み会 2 時間・それ以外は 60 分 */
export const defaultMinutes = (kind: DraftErrand['kind']): number => DURATION[kind] ?? 60;

/**
 * 出発の時刻から決める用事に、開始（＝到着の見込み）と終了を入れる。
 * - 終了の時刻が書かれている（開始が無く終了がある／endFixed）：着くのがそれより前なら、終了はそのまま。
 *   着くのが終了以後なら、書かれた終了は使えないので、既定の長さにして、仮定に出す
 *   （provisional＝概算の到着で置くときは、仮の終了を置くだけで、印と仮定は変えない）
 * - それ以外：前の開始・終了の長さを保つ。無ければ、答えてあった長さ（minutes）、それも無ければ既定の長さ（食事・飲み会のほかは、仮定に出す。
 *   ここに来るのは、確認の上限に達したあと・修正や削除のとき。新しい計画では、先に「何時ごろまでか」を質問する）
 */
export function placeFloating(
  errand: DraftErrand,
  start: Date,
  options: { provisional?: boolean } = {},
): void {
  const assumeEnd = () => {
    errand.assumed = [...new Set([...errand.assumed, 'end' as const])];
  };
  // 初めて置く用事に、終了だけがある：利用者が書いた終了
  if (!errand.start && errand.end) errand.endFixed = true;
  let end: number;
  if (errand.endFixed && errand.end && Date.parse(errand.end) > start.getTime()) {
    end = Date.parse(errand.end);
  } else if (errand.endFixed) {
    // 概算の到着（provisional）では、書かれた終了を捨てない：仮の終了を置くだけにして、
    // 既定の長さに切り替えるかどうかは、実際の到着で決める（呼び出し側が、書かれた終了を戻してから置き直す）
    if (!options.provisional) {
      delete errand.endFixed;
      assumeEnd();
    }
    end = start.getTime() + defaultMinutes(errand.kind) * MINUTE;
  } else if (errand.start && errand.end) {
    end = start.getTime() + (Date.parse(errand.end) - Date.parse(errand.start));
  } else if (errand.minutes) {
    // 長さを答えてある（「1時間くらい」）：着いてから、その長さ。仮定ではない
    end = start.getTime() + errand.minutes * MINUTE;
  } else {
    if (!DURATION[errand.kind]) assumeEnd();
    end = start.getTime() + defaultMinutes(errand.kind) * MINUTE;
  }
  delete errand.minutes;
  errand.start = toIso(start);
  errand.end = toIso(new Date(end));
  errand.fromDeparture = true;
}

/**
 * 用事に足りない項目。当日の入力の用事で、開始が過ぎているものは、開始を聞き直す。
 * floating（出発の時刻から開始を決める用事）は、開始を不足にしない（到着の時刻が開始になる）。
 * 終了（何時ごろまでか）は、書かれていなければ不足にする（食事・飲み会は、既定の長さがあるので聞かない）
 */
function missingOf(errand: DraftErrand, now: Date, floating?: DraftErrand): Missing[] {
  if (errand === floating) {
    return [
      errand.at === 'place' && !errand.spot && ('place' as const),
      !errand.end && !errand.minutes && !DURATION[errand.kind] && ('end' as const),
    ].filter((m) => m !== false);
  }
  const past =
    errand.source === 'input' &&
    !errand.assumed.includes('start') &&
    errand.start !== undefined &&
    Date.parse(errand.start) < now.getTime();
  return [
    errand.at === 'place' && !errand.spot && ('place' as const),
    (!errand.start || past) && ('start' as const),
    // 食事・飲み会の終了は、開始が分かれば既定の所要時間で決まるので、聞かない。長さを答えてある用事も聞かない
    !errand.end && !errand.minutes && !DURATION[errand.kind] && ('end' as const),
  ].filter((m) => m !== false);
}

/** 所要時間の既定（分）：食事 60 分、飲み会 2 時間（それ以外は質問で聞く） */
const DURATION: Record<DraftErrand['kind'], number | undefined> = {
  meal: 60,
  party: 120,
  other: undefined,
};
function fillDefaults(draft: Draft): void {
  for (const errand of draft.errands) {
    // 長さを答えてある用事は、その長さ。開始が決まったら、終了に直す
    const minutes = errand.minutes ?? DURATION[errand.kind];
    if (errand.start && !errand.end && minutes) errand.end = plus(errand.start, minutes);
    if (errand.end) delete errand.minutes;
  }
}

const LABEL: Record<Missing, string> = {
  place: '場所',
  start: '開始の時刻',
  end: '何時ごろまでか',
};

/**
 * 次に確認すること（無ければ undefined）。不足のある用事を、開始の早い順に、1回に1件ずつ聞く。
 * candidates は、場所を1つに決められなかった用事の、検索の結果。
 * 家を出る時刻が書かれていて、開始の無い用事が1件だけのとき（floatingErrand）は、その用事の開始を聞かない
 * （終了が書かれていなければ、「何時ごろまでか」は聞く。質問の文に、家を出る時刻は入れない）
 */
export function nextPending(
  draft: Draft,
  candidates: Map<string, Spot[]>,
  now: Date,
): Pending | undefined {
  fillDefaults(draft);
  // 出発の時刻から開始を決める用事には、開始を聞かない（場所と、何時ごろまでかを確かめる）
  const floating = floatingErrand(draft);
  const errands = selectedErrands(draft);
  // 質問での呼び方。同じ題名の用事がほかにあるときだけ、どの用事かが分かるよう、開始の時刻（無ければ場所）を添える
  // （「打ち合わせ」が 2 件 →「「打ち合わせ」（11:00 から）」）。題名が重ならなければ、いままでどおり題名だけ
  const named = (errand: DraftErrand) => {
    const shared = errands.some((e) => e !== errand && e.title === errand.title);
    const hint = !shared ? undefined : errand.start ? `${hhmm(errand.start)} から` : errand.place;
    return `「${errand.title}」${hint ? `（${hint}）` : ''}`;
  };
  for (const errand of errands) {
    const missing = missingOf(errand, now, floating);
    if (missing.length === 0) continue;
    if (missing.includes('place') && errand.place) {
      const options = (candidates.get(errand.id) ?? []).map((s, i) => ({ id: `p${i + 1}`, ...s }));
      return {
        kind: 'place',
        errandId: errand.id,
        question: `${named(errand)}の場所はどちらですか？`,
        options,
      };
    }
    const asked = missing.map((m) => LABEL[m]).join('と、');
    const past = errand.start && missing.includes('start');
    return {
      kind: 'question',
      errandId: errand.id,
      missing,
      question: past
        ? `「${errand.title}」の開始の時刻（${hhmm(errand.start ?? '')}）は過ぎています。${asked}を教えてください`
        : `${named(errand)}について、${asked}を教えてください`,
    };
  }
  return undefined;
}

/**
 * 質問の上限に達したあと、残りの不足を仮定で埋める。場所が決まらない用事は外す。注意の文を返す。
 * 開始は「今日＝現在の2時間後を30分単位に切り上げ、明日＝10:00」、所要時間は 60 分、場所は検索の先頭の結果
 */
export function assume(
  draft: Draft,
  candidates: Map<string, Spot[]>,
  now: Date,
  home: LatLng,
): string[] {
  const warnings: string[] = [];
  const HALF_HOUR = 30 * MINUTE;
  // 今日の計画で、2時間後が翌日になるときは、対象日の 23:30 にする
  const later = toIso(new Date(Math.ceil((now.getTime() + 2 * 3600_000) / HALF_HOUR) * HALF_HOUR));
  const soon = later.startsWith(draft.date) ? later : atTime(draft.date, '23:30');
  // 仮定で置く開始。時刻の無い用事が複数あれば、前の用事が終わってから始める
  let slot = jstDate(now) === draft.date ? soon : atTime(draft.date, '10:00');
  // 出発の時刻から開始を決める用事の開始・終了は、ここでは置かない（計画の組み立てが、到着の時刻から決める。
  // 終了が無ければ、既定の長さにして、仮定に出す）
  const candidate = floatingErrand(draft);
  // ほかの用事の開始を仮定で置く回は、出発を固定しない（planner も固定をやめる）。
  // その用事の開始・終了も、ほかの用事と同じ決まりで、ここで置く（開始が無いまま、計画から消えないように）
  const floating = selectedErrands(draft).some(
    (e) => e !== candidate && missingOf(e, now).includes('start'),
  )
    ? undefined
    : candidate;
  for (const errand of selectedErrands(draft)) {
    const missing = missingOf(errand, now, floating);
    if (missing.includes('place')) {
      const spot = candidates
        .get(errand.id)
        ?.find((s) => distanceMeters(home, s.location) <= ASSUME_WITHIN_METERS);
      if (!spot) {
        errand.selected = false;
        warnings.push(`「${errand.title}」は、場所が決まらなかったため、計画から外しました`);
        continue;
      }
      setSpot(errand, spot, home);
      // 自宅で迎える用事になったら、出発から決める用事ではない：開始・終了を、ほかの用事と同じように仮定する
      if (errand === floating && errand.at !== 'place') missing.push(...missingOf(errand, now));
    }
    if (missing.includes('start')) {
      errand.start = slot;
      // 過ぎた時刻（23:30 を過ぎた今日の計画）・翌日になる時刻には、置けない
      if (Date.parse(slot) <= now.getTime() || !slot.startsWith(draft.date)) {
        errand.selected = false;
        warnings.push(`「${errand.title}」は、その日のうちに始められないため、計画から外しました`);
        continue;
      }
      // 答えてあった終了は、仮定した開始より後なら残す
      if (errand.end && Date.parse(errand.end) <= Date.parse(errand.start)) delete errand.end;
    }
    if (errand.start && !errand.end && errand.minutes) {
      // 長さを答えてある用事は、その長さ（仮定ではない）
      errand.end = plus(errand.start, errand.minutes);
      delete errand.minutes;
    } else if (errand.start && !errand.end) {
      errand.end = plus(errand.start, DURATION[errand.kind] ?? 60);
      missing.push('end');
    }
    if (missing.includes('start')) slot = errand.end ?? slot;
    errand.assumed = [...new Set([...errand.assumed, ...missing])];
  }
  return warnings;
}

/**
 * 下書きの予定を、現在の設定で見直す：カレンダーの同意が OFF ならカレンダー由来の用事を落とし、
 * 無くなった・スキップしたルーティンを落とす。入力の用事にまとめていた場合は、入力の値に戻す。
 * 確認の対象の用事が落ちたときは、確認を「回答すれば続きから作る」だけのものに替える
 */
export function reconcile(draft: Draft, ctx: Pick<PlanContext, 'user' | 'events'>): void {
  const routines = new Set(ctx.events.filter((e) => e.date === draft.date).map((e) => e.ref));
  const usable = (ref: string) =>
    ref.startsWith('c') ? ctx.user.calendarUsageConsent : routines.has(ref);
  draft.errands = draft.errands.filter((e) => e.source === 'input' || !e.ref || usable(e.ref));
  for (const errand of draft.errands) {
    if (errand.source !== 'input' || !errand.ref || usable(errand.ref)) continue;
    if (errand.original?.place !== errand.place) {
      // 予定の場所が自宅のすぐ近くで「自宅で迎える」になっていた用事も、入力の場所を検索し直す
      delete errand.spot;
      errand.at = 'place';
    }
    Object.assign(errand, { place: undefined, start: undefined, end: undefined }, errand.original);
    delete errand.ref;
    delete errand.original;
  }
  const exists = (id?: string) => draft.errands.some((e) => e.id === id);
  draft.homeBetween = draft.homeBetween.filter(exists);
  if (draft.pending?.errandId && !exists(draft.pending.errandId)) {
    draft.pending = {
      kind: 'question',
      question: '予定の設定が変わりました。回答すると、続きから計画を作ります',
    };
  }
}

/** 立寄りの呼び名：チェーン名、無ければ探す言葉（一覧に無い店だけ）、無ければ種類の名前 */
export const stopLabel = (stop: Pick<DraftStop, 'category' | 'chain' | 'word'>) =>
  stop.chain ?? stop.word ?? (stop.category === 'restaurant' ? '食事' : STORE_LABEL[stop.category]);

/** 場所の指定の地点の呼び名（自宅、または「用事の題名」） */
export const nearLabel = (draft: Pick<Draft, 'errands'>, near: string) =>
  near === 'home' ? '自宅' : `「${draft.errands.find((e) => e.id === near)?.title ?? '用事'}」`;

/** 立寄りの名前の言い換え（文に書かれやすい別の呼び方 → 種類） */
const STOP_ALIAS: Partial<Record<StoreCategory, readonly string[]>> = {
  drugstore: ['薬局'],
  bakery: ['ベーカリー'],
};
/** 用事を指す言葉・店の名前の一部にならない、前後の字（「東池袋の花屋」の「池袋」を、池袋として読まない） */
const WORD_CHAR = /[\p{Script=Han}\p{Script=Katakana}ーA-Za-z0-9]/u;

/**
 * 文に書かれた、立寄りの場所の指定（「家の近くの花屋にして」「花屋は池袋の近くにして」「池袋の花屋にして」）を、
 * どの立寄りの、どの地点（自宅、または用事）の指定かに決める。下書きは書き換えない（setPlaceHints で書く）。
 * 書いていない指定を付けるほうが、読めないより害が大きいので、読むのは、次の形に当てはまる文だけ（迷う形は読まない）。
 * 言い回し＝「家の近く」「ランチの近く」（placePhrasesIn）と、用事の書かれた場所（「池袋」。F1 だけ）。
 * 名前＝選ばれている立寄りの、チェーン名／探す言葉／種類の呼び名／言い換え。節＝「、」「。」改行で区切った 1 かたまり
 * - F1：言い回し＋「の／にある」＋すぐ名前（「家の近くの花屋にして」「池袋の花屋にして」「家から近いドラッグストア」）
 * - F3：言い回し＋「で」＋すぐ名前（「家の近くでスーパーに寄る」）
 *   F1・F3 は、名前のあとが、節の終わり／立寄り・店の変更の言い方（「に寄る」「で買う」「にして」「がいい」）のときだけ
 *   （「は・と・や」、用事の場所の説明（「で待ち合わせ」）が続けば、読まない）
 * - F2：名前＋「は／を／も／だけ」＋すぐ言い回し＋指定の終わり方（「花屋は家の近くにして」）。
 *   名前の前が「（別の立寄りの名前）も／と／や」なら、読まない（「花屋も薬局も家の近くにして」）
 * - F0：名前なし。修正だけ。節が、言い回し＋指定の終わり方だけ（「家の近くにして」「家の近くの店にして」）。
 *   立寄りは、この修正で書かれた 1 件（touched）、無ければ、計画に 1 件だけのとき
 * 地点：自宅、または、場所へ行く用事のうち最初か最後のもの（そこは、いつも店を探しているので、検索が増えない）。
 * 用事を指す言葉は、選ばれている用事の題名・書かれた場所・確定した場所名の、1 件だけに含まれるとき。
 * 否定は 2 段：
 * - すぐ後ろの否定（F1・F3 は名前の、F2・F0 は言い回しのすぐ後ろ。「ではなく」「にはしないで」「は嫌」）：指定として読まない。
 *   立寄りが決まれば、その立寄りと、否定された地点を cleared に返す（指定を消し、その修正では、その地点を避けて選ばせる）
 * - 同じ節のあとのほうの、否定・取りやめの言葉（「花屋は家の近くにして本屋はやめる」）：何もしない
 * unbound は、修正の注意の文にする地点の呼び名（「自宅の近く」）。入れるのは、F1・F3 のすぐ後ろが計画に無い店の言葉／
 * 同じ名前の立寄りが 2 件以上で決められない／F0 で立寄りが 2 件以上で決められない、のときだけ
 */
export function placeHints(
  text: string,
  draft: Draft,
  options: { revision?: boolean; touched?: readonly string[] } = {},
): { set: Map<string, string>; cleared: Map<string, string>; unbound: string[] } {
  const plain = text.normalize('NFKC');
  const stops = selectedStops(draft);
  const errands = selectedErrands(draft).filter((e) => e.at === 'place');
  const edges = new Set([errands[0]?.id, errands.at(-1)?.id]);
  const touched = (options.touched ?? []).filter((id) => stops.some((s) => s.id === id));
  /** 立寄りの名前（チェーン名・探す言葉・種類の呼び名・言い換え）と、その名前の立寄り */
  const names = new Map<string, DraftStop[]>();
  for (const stop of stops) {
    const own = [
      stop.chain,
      stop.word,
      STORE_LABEL[stop.category],
      ...(STOP_ALIAS[stop.category] ?? []),
    ];
    for (const name of own) if (name) names.set(name, [...(names.get(name) ?? []), stop]);
  }
  const byLength = [...names.keys()].sort((a, b) => b.length - a.length);
  /** 同じ名前の立寄りが 2 件以上なら、この修正で書かれた立寄りが 1 件だけのとき、それ */
  const oneOf = (found: readonly DraftStop[]) => {
    if (found.length === 1) return found[0];
    const written = found.filter((s) => touched.includes(s.id));
    return written.length === 1 ? written[0] : undefined;
  };

  interface Hint {
    near: string;
    start: number;
    end: number;
    clause: { start: number; end: number };
    /** 「近く」の無い書き方（用事の書かれた場所だけ）。F1 でだけ読む */
    bare?: true;
  }
  const found: Hint[] = [];
  for (const phrase of placePhrasesIn(plain)) {
    const { target } = phrase;
    if (target === 'home') {
      found.push({ ...phrase, near: 'home' });
      continue;
    }
    // 用事を指す言葉：1 件の用事にだけ当たり、それが最初か最後の用事のとき
    const hit = errands.filter((e) =>
      [e.title, e.place, e.spot?.name].some((value) => value?.includes(target.word)),
    );
    if (hit.length === 1 && edges.has(hit[0]!.id)) found.push({ ...phrase, near: hit[0]!.id });
  }
  // 「近く」の無い書き方（「池袋の花屋」）：用事の書かれた場所＋「の」＋立寄りの名前。
  // 修正では、計画に無い店の言葉（「池袋の花屋にして」で、計画が本屋のまま）も拾い、注意の判定に渡す
  // （拾うのは、店の言葉の決まり（shopWordsIn）に当たる言葉だけ。「池袋のカフェで打ち合わせ」は拾わない）
  for (const errand of errands) {
    const place = errand.place?.normalize('NFKC') ?? '';
    if ([...place].length < 2 || !edges.has(errand.id)) continue;
    if (errands.filter((e) => e.place?.normalize('NFKC') === place).length !== 1) continue;
    for (let at = plain.indexOf(place); at >= 0; at = plain.indexOf(place, at + 1)) {
      const end = at + place.length;
      const before = plain.slice(0, at).search(/[^、。\n,]*$/u);
      const rest = plain.slice(end).search(/[、。\n,]|$/u);
      const next = plain[end] === 'の' ? plain.slice(end + 1, end + rest) : undefined;
      const named =
        next !== undefined &&
        (byLength.some((name) => next.startsWith(name)) ||
          (options.revision === true &&
            shopWordsIn(next, options).some((word) => next.startsWith(word))));
      if (!named || (at > 0 && WORD_CHAR.test(plain[at - 1]!))) continue;
      found.push({
        near: errand.id,
        start: at,
        end,
        clause: { start: before, end: end + rest },
        bare: true,
      });
    }
  }
  found.sort((a, b) => a.start - b.start);

  /** 立寄りごとの結果（後ろの指定が勝つ）。near＝指定、avoid＝否定された地点 */
  const result = new Map<string, { near: string } | { avoid: string }>();
  const unbound: string[] = [];
  for (const hint of found) {
    const head = plain.slice(hint.clause.start, hint.start);
    const tail = plain.slice(hint.end, hint.clause.end).trimEnd();
    const place = `${nearLabel(draft, hint.near)}の近く`;
    /** 決まった立寄りに、指定（否定なら、指定を消す）を書く。決められなければ、注意（指定のときだけ） */
    const settle = (stop: DraftStop | undefined, denied: boolean, warn: boolean) => {
      if (stop) result.set(stop.id, denied ? { avoid: hint.near } : { near: hint.near });
      else if (warn && !denied && options.revision) unbound.push(place);
    };
    /** すぐ後ろの否定なら否定、あとのほうに否定の言葉があれば何もしない（undefined）、どちらでもなければ指定 */
    const denial = (rest: string) =>
      DENIED_AT_ONCE.test(rest) ? true : DENIED_LATER.test(rest) ? undefined : false;

    // F1・F3：言い回し＋「の／にある／で」＋すぐ名前
    // （「家から近い」は、そのまま名前が続く：「家から近いドラッグストア」）
    const close = plain.slice(hint.start, hint.end).endsWith('近い');
    const link = (close ? /^/u : /^(?:の|にある|で)/u).exec(tail)?.[0];
    if (link !== undefined) {
      const named = tail.slice(link.length);
      const name = byLength.find((n) => named.startsWith(n));
      // 計画に無い店の言葉（「家の近くの花屋にして」で、計画が本屋のまま）
      const unknown = name
        ? undefined
        : shopWordsIn(named, options).find((word) => named.startsWith(word));
      const word = name ?? unknown;
      if (word !== undefined) {
        const rest = named.slice(word.length);
        const denied = denial(rest);
        if (denied === undefined || (!denied && !NAME_END.test(rest))) continue;
        settle(name ? oneOf(names.get(name)!) : undefined, denied, true);
        continue;
      }
    }
    if (hint.bare) continue;
    const denied = denial(tail);
    if (denied === undefined || (!denied && !PLACE_END.test(tail))) continue;
    // F2：名前＋「は／を／も／だけ」＋すぐ言い回し＋指定の終わり方
    // 名前の直前が言葉の字なら、別の店の名前の一部なので、照合しない
    // （計画に「ローソン」だけがあるときの「ナチュラルローソンは家の近くにして」）
    const lead = byLength.find((name) => {
      const at = new RegExp(`${escapeRegExp(name)}(?:は|を|も|だけは?)$`, 'u').exec(head)?.index;
      return at !== undefined && !(at > 0 && WORD_CHAR.test(head[at - 1]!));
    });
    if (lead) {
      // 立寄りを 2 つ並べた指定（「花屋も薬局も家の近くにして」）は、読まない
      const front = head.replace(new RegExp(`${escapeRegExp(lead)}(?:は|を|も|だけは?)$`, 'u'), '');
      if (byLength.some((name) => new RegExp(`${escapeRegExp(name)}[もとや]$`, 'u').test(front))) {
        continue;
      }
      settle(oneOf(names.get(lead)!), denied, true);
      continue;
    }
    // F0：名前なし。修正だけ。節が、言い回し＋指定の終わり方だけ。
    // 否定でも、節の全体が、名前なしの否定だけのとき（「家の近くではなく」「家の近くはやめてほしい」）。
    // 否定のあとに用事の説明が続く節（「家の近くではなく東京駅で待ち合わせ」）は、何もしない
    if (!options.revision || !BARE_HEAD.test(head.trim())) continue;
    if (denied && !DENIED_END.test(tail)) continue;
    const stop =
      touched.length === 1
        ? stops.find((s) => s.id === touched[0])
        : touched.length === 0 && stops.length === 1
          ? stops[0]
          : undefined;
    settle(stop, denied, stops.length >= 2);
  }
  const of = <K extends 'near' | 'avoid'>(key: K) =>
    new Map(
      [...result].flatMap(([id, value]) =>
        key in value ? [[id, (value as Record<K, string>)[key]] as const] : [],
      ),
    );
  return { set: of('near'), cleared: of('avoid'), unbound: [...new Set(unbound)] };
}

/**
 * 名前のあとに続いてよいもの（F1・F3）：節の終わり、または、立寄り・店の変更の言い方
 * （「に（も）寄る・行く」「にして・にする・に変更」「で買う・探す・受け取る」「で（品目）を買う」「でお願い」「がいい」「を追加」「だけ」）。
 * 用事の場所の説明（「家の近くのスーパーで待ち合わせ」「家の近くのスーパーに13時」）は、読まない
 */
const NAME_END =
  /^(?:$|(?:に|へ)も?(?:寄|立ち寄|よ[るりっ]|行|い[くきっ])|に(?:して|する|したい|します|変え|替え|変更)|で(?:[^をにでがはて]{1,12}を)?(?:買|探|受け取)|で(?:お願い|$)|がいい|が良い|を追加|を入れ|だけ)/u;
/**
 * 指定の終わり方（F2・F0）：（「の店・のお店・のところ」）＋「にして・にする・に変えて・に替えて・に変更・がいい・が良い・
 * でお願い・で・に」＋（「ください・ほしい」など）で、節が終わる。または、言い回しで節が終わる
 */
const PLACE_END =
  /^(?:の(?:お店|店|ところ))?(?:(?:にして|にする|にしたい|に変えて|に替えて|に変更|がいい|が良い|でお願い|で|に)(?:して|します|したい|ください|下さい|ほしい|欲しい|です|ね|よ)*)?!?$/u;
/** F0 の節の頭：空、または、これだけ */
const BARE_HEAD = /^(?:やっぱり|やはり|帰りに|店は|お店は|場所は)?$/u;
/** すぐ後ろの否定：「では（じゃ・で）な〜」「以外」「に（は）しな〜」「に（は）こだわらな〜」「は／を＋やめ・止め・避け・嫌・いや・なし」 */
const DENIED_AT_ONCE =
  /^(?:の(?:お店|店|ところ))?(?:では?な[くいけ]|じゃな[くいけ]|以外|には?しな|には?こだわらな|[はを](?:やめ|止め|避け|さけ|嫌|いや|なし))/u;
/**
 * 名前の無い否定（F0）で、節が否定だけで終わる形：すぐ後ろの否定のあとが、ひらがなだけ
 * （「ではなく」「じゃないほうがいい」「にはしないでください」「は避けて欲しい」）
 */
const DENIED_END = new RegExp(
  `${DENIED_AT_ONCE.source}(?:[\\p{Script=Hiragana}ー]|欲し|下さ|良)*!?$`,
  'u',
);
/** 同じ節のあとのほうにあれば、指定として読まない言葉（否定・取りやめ） */
const DENIED_LATER =
  /ない|なく|なし|ず|ません|やめ|止め|避け|さけ|嫌|いや|不要|中止|キャンセル|取りやめ|とりやめ|取り消|こだわら|別の|ほかの|他の|以外/u;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 場所の指定を、下書きの立寄りに書く（新しい指定で替える・否定で消す） */
function setPlaceHints(
  draft: Draft,
  hints: Pick<ReturnType<typeof placeHints>, 'set'> & { cleared?: ReadonlyMap<string, string> },
): void {
  for (const stop of draft.stops) {
    const near = hints.set.get(stop.id);
    if (near) stop.near = near;
    else if (hints.cleared?.has(stop.id)) delete stop.near;
  }
}

type IntentStop = Interpretation['stops'][number];
/** 一覧に無い店（other）で、チェーン名が無い立寄り（書かれた言葉で探す対象） */
const unlisted = (stop: IntentStop) => stop.category === 'other' && !stop.chain;

/**
 * 品目が、入力文にそのまま書かれていて、店を探す言葉にできるとき、その位置。できなければ undefined。
 * メモから読み取った品目（入力文に無い）・記号を含む品目・広い言葉（「買い物」）は、使わない
 */
function itemAtIn(inputText: string, item: string): DraftStop['itemAt'] {
  const start = item.length > 0 ? inputText.indexOf(item) : -1;
  return start >= 0 && itemWord(item) !== undefined ? { start, length: item.length } : undefined;
}

/** 位置（itemAt）の指す入力文の文字が、この品目と同じか（開始だけでなく、長さも見る） */
const sameItemAt = (at: NonNullable<DraftStop['itemAt']>, inputText: string, item: string) =>
  item.length === at.length && inputText.slice(at.start, at.start + at.length) === item;

/**
 * 立寄りの店を探す言葉（検索語）。店の言葉（word）、無ければ、入力文から切り出した品目（itemAt）。
 * inputText は、計画の入力文（plan.input_text。後ろに修正の文が続いていてもよい）。
 * 切り出した言葉は、使うたびに確かめ直す（位置が合わない・使えない言葉なら、探さない）
 */
export function searchWordOf(
  stop: Pick<DraftStop, 'word' | 'itemAt'>,
  inputText: string,
): string | undefined {
  if (stop.word) return stop.word;
  if (!stop.itemAt) return undefined;
  const { start, length } = stop.itemAt;
  const item = inputText.slice(start, start + length);
  return item.length === length ? itemWord(item) : undefined;
}

/**
 * 一覧に無い店（other・チェーン名なし）の立寄りを、何で探すか。決まらなければ空（探さない）。
 * - 品目があるとき：品目が 1 つだけで、入力文にそのまま書かれていれば、その位置（itemAt。「甘いもの」）。
 *   品目が 2 つ以上・広い言葉・メモ由来（入力文に無い）なら、探さない。修正（revision）では、品目では探さない
 * - 品目が無いとき：入力文（修正では、修正の文）から取り出した店の言葉（word。「本屋」）。用事の題名・場所、
 *   チェーン名に含まれる言葉は除く。言葉が 1 つで、品目の無い対象の立寄りも 1 件のときだけ使う
 *   （どの立寄りの言葉かを、決められるときだけ）
 */
function stopSearch(
  stop: IntentStop,
  intent: Interpretation,
  text: string,
): Pick<DraftStop, 'word' | 'itemAt'> {
  if (!unlisted(stop)) return {};
  if (stop.items.length > 0) {
    const itemAt = stop.items.length === 1 ? itemAtIn(text, stop.items[0]!) : undefined;
    return itemAt ? { itemAt } : {};
  }
  if (intent.stops.filter((s) => unlisted(s) && s.items.length === 0).length !== 1) return {};
  const taken = [
    ...intent.errands.flatMap((e) => [e.title, e.place ?? '']),
    ...intent.stops.map((s) => s.chain ?? ''),
  ];
  const words = shopWordsIn(text).filter((word) => !taken.some((t) => t.includes(word)));
  return words.length === 1 ? { word: words[0] } : {};
}

/**
 * 修正の文から取り出した店の言葉を、どの立寄りに付けるか（removeFromDraft のあとに呼ぶ）。
 * 対象は、一覧に無い店（other・チェーン名なし）で、品目の無い立寄り。用事の題名・場所（いまの計画のものも）、
 * チェーン名に含まれる言葉と、対象の立寄りがすでに持っている言葉は、新しい言葉に数えない。
 * - 新しい言葉が 1 つで、探す言葉を持たない立寄り（足した立寄りなど）が 1 件：その立寄りに付ける（「帰りに花屋にも寄る」）
 * - 修正の文の店の言葉が 1 つだけで、対象が、言葉を持つ立寄り 1 件だけ：その言葉に替える（「本屋はやめて花屋にする」）
 * - それ以外で、新しい言葉があるとき（「本屋と花屋に寄る」、対象が 2 件以上）：決めない。
 *   前の言葉のままにして、その言葉を kept に返す（注意の文にする）
 */
function revisedWords(
  draft: Draft,
  intent: Interpretation,
  instruction: string,
): { words: Map<IntentStop, string>; kept: string[] } {
  const words = new Map<IntentStop, string>();
  const removed = new Set(intent.removedIds);
  const targets = intent.stops.filter(
    (s) => unlisted(s) && s.items.length === 0 && !(s.id && removed.has(s.id)),
  );
  const before = (s: IntentStop) => draft.stops.find((x) => x.selected && x.id === s.id);
  const held = targets.flatMap((s) => before(s)?.word ?? []);
  const taken = [
    ...[...intent.errands, ...draft.errands].flatMap((e) => [e.title, e.place ?? '']),
    ...intent.stops.map((s) => s.chain ?? ''),
  ];
  const found = shopWordsIn(instruction, { revision: true }).filter(
    (word) => !taken.some((t) => t.includes(word)),
  );
  const fresh = found.filter((word) => !held.includes(word));
  if (fresh.length === 0) return { words, kept: [] };
  const bare = targets.filter((s) => !before(s)?.word && !before(s)?.itemAt);
  const [word] = fresh;
  if (fresh.length === 1 && bare.length === 1) words.set(bare[0]!, word!);
  else if (found.length === 1 && bare.length === 0 && targets.length === 1)
    words.set(targets[0]!, word!);
  else return { words, kept: held };
  return { words, kept: [] };
}

/** API 仕様（openapi.yaml）の Clarification にする。count は、これまでの質問の回数 */
export function toClarification(draft: Draft, count: number) {
  const { pending } = draft;
  if (!pending) return null;
  const selection = pending.kind === 'selection';
  const options = selection
    ? [
        ...[...draft.errands].sort(byStart).map((e) => ({
          id: e.id,
          group: 'errand' as const,
          label: e.title,
          detail: e.place,
          source: e.source,
          startTime: e.start,
          endTime: endOf(e),
          selected: e.selected,
          needsPlace: e.needsPlace,
        })),
        ...draft.stops.map((s) => ({
          id: s.id,
          group: 'stop' as const,
          label: stopLabel(s),
          selected: s.selected,
        })),
      ]
    : (pending.options ?? []).map((o) => ({
        id: o.id,
        group: 'place' as const,
        label: o.name,
        detail: o.address,
      }));
  return {
    kind: pending.kind,
    token: draft.rev,
    question: pending.question,
    count,
    maxCount: MAX_QUESTIONS,
    options,
    ...(selection && {
      limits: {
        maxErrands: MAX_ERRANDS,
        maxStops: MAX_STOPS,
        minTotal: 1,
        gapMinutes: GAP_MINUTES,
      },
    }),
    allowFreeText: !selection,
  };
}
