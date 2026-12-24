/**
 * 計画生成の流れ。入口（新規・確認への回答・修正・項目の削除）ごとに始める位置が違うだけで、
 * 場所の確定から先（advance）と保存（savePlan）は共通。
 *
 *   新規：読み取り（AI①）→ 下書き → 予定の一覧（必要なときだけ）→ advance
 *   回答：回答の反映（自由入力は AI①の差分）→ advance
 *   修正：修正指示の読み取り（AI①）→ 下書きに反映 → advance（確認はせず、仮定で埋める）
 *   削除：下書きから外す → advance（立寄りの削除なら、店と判断文はそのまま使い、AI を呼ばない）
 *   advance：場所の確定 → 確認（場所の候補・質問。2回まで）→ 店の候補 → 判断（AI②）
 *            → 選択の検証 → 経路の取得と組み立て → 名称の検証
 *
 * 外部 API を呼ぶ部分（〜advance）と DB に書く部分（savePlan）を分けている。
 * 期限（13 秒）は、呼び出し側（routes/plans.ts）が前者にだけ掛ける。
 */
import { and, eq, sql } from 'drizzle-orm';
import type { GoogleMapsClient } from '../adapters/google-maps.js';
import { ExternalApiError } from '../adapters/http.js';
import type { Db } from '../db/client.js';
import { repositories } from '../db/repositories/index.js';
import type { NewAgentSession } from '../db/repositories/agent-session-repository.js';
import type { Plan } from '../db/repositories/plan-repository.js';
import { plan as planTable, planItem, slotEvaluation } from '../db/schema.js';
import { AppError, validationError } from '../errors.js';
import { RateLimitedError } from '../rate-limit.js';
import { clip, SHAPE_MISMATCH, type Ai } from './ai.js';
import {
  composePlan,
  shoppingStartOf,
  type Composed,
  type ComposeErrand,
  type Priority,
  type Travel,
} from './compose.js';
import type { PlanContext } from './context.js';
import {
  applyPatch,
  applyPlaceChoice,
  applyRevision,
  applySelection,
  assume,
  assumptionsOf,
  createDraft,
  defaultMinutes,
  eventPlace,
  floatingErrand,
  MAX_QUESTIONS,
  needsSelection,
  nextPending,
  placeFloating,
  reconcile,
  removeFromDraft,
  selectedErrands,
  selectedStops,
  setSpot,
  searchWordOf,
  nearLabel,
  stopLabel,
  hhmm,
  type Draft,
  type DraftErrand,
  type DraftStop,
  type SelectionAnswer,
} from './draft.js';
import {
  findPlaces,
  findStores,
  type Spot,
  type StoreAnchor,
  type TravelOptions,
} from './lookup.js';
import {
  normalizeInterpretation,
  areaName,
  durationIn,
  facilityIn,
  normalizePatch,
  settleStopover,
  targetAnchors,
  targetOptions,
} from './normalize.js';
import { decideCall, interpretCall, patchCall } from './prompts.js';
import { SLOTS, type SlotId, type SlotType } from './slots.js';
import { jstDate, jstTime, toIso } from './time.js';

export const DAILY_LIMIT = 20;

export interface PlannerDeps {
  ai: Ai;
  maps: GoogleMapsClient;
  /** 利用者の設定（歩く速さ・優先条件）に合わせた、移動の取得 */
  travel: (options: TravelOptions) => Travel;
  now: () => Date;
  /** 期限までの残り時間（ミリ秒）。やり直し・取り直しをするかの判断に使う */
  remainingMs: () => number;
  /** 調査用の記録（件数などの数値だけ。店名・場所・入力文は渡さない） */
  log?: (data: Record<string, unknown>, message: string) => void;
}

type Session = Omit<NewAgentSession, 'planId'>;

export interface Outcome {
  status: 'clarifying' | 'completed' | 'error';
  draft: Draft;
  /** これまでに出した質問の回数（この結果の質問を含む。予定の一覧は数えない） */
  questions: number;
  composed?: Composed;
  assumptions: string[];
  warnings: string[];
  /** 立寄りごとの品目（AI①が読み取った応答のときだけ。保存しない） */
  purchaseItems?: { sourceId: string; items: string[] }[];
  sessions: Session[];
}

export type ClarifyAnswer = Partial<SelectionAnswer> & { answer?: string };

/** 409 CONFLICT。理由（HOME_NOT_SET など）を details[].field に入れる */
export const conflict = (reason: string, message: string) =>
  new AppError(409, 'CONFLICT', '現在の状態では実行できません', [{ field: reason, message }]);

const timeOf = (iso?: string) => (iso ? hhmm(iso) : null);
const invalid = (field: string, message: string) => validationError([{ field, message }]);

const STATION = /([一-龠々ヶァ-ヶー]{1,12})駅/g;
/** 駅名ではない「◯◯駅」（最寄駅・乗換駅・各駅停車 など） */
const GENERIC = /^(最寄|乗換|各|到着|出発|下車|乗車|降車|途中|隣|同|当|次|始発|終着|目的)$/;

/**
 * 文の中の「◯◯駅」に、知っている名称（経路の駅名と、sources に書かれた駅名）に無いものがあるか。
 * AI が書いた文に、実在の確認が取れない駅名を残さないために使う。
 * 前に語が続く書き方（「13時東京駅」）を通すため、末尾の一致で比べる。そのため、
 * 「新宿」を知っているときの「西新宿駅」のように、前に字が付いただけの別の駅は見分けられない
 */
export function hasUnknownStation(text: string, stations: string[], sources: string): boolean {
  const known = [
    // 括弧書き（「大宮（埼玉県）」）を外し、「駅」の有無をそろえる
    ...stations.map((s) => s.replace(/[（(].*$/, '').replace(/駅$/, '')),
    ...[...sources.matchAll(STATION)].map((m) => m[1] ?? ''),
  ].filter((s) => s.length >= 2);
  return [...text.matchAll(STATION)].some(([, run = '']) => {
    if (GENERIC.test(run)) return false;
    return !known.some((s) => run.endsWith(s) || (run.length >= 2 && s.endsWith(run)));
  });
}

/** 新規：入力文を読み取り、下書きを作って進める */
export async function startPlan(
  deps: PlannerDeps,
  ctx: PlanContext,
  inputText: string,
): Promise<Outcome> {
  const now = deps.now();
  const today = jstDate(now);
  // AI の出力は、使う前に整える（1か所に決まらない呼び方の場所を、固有の場所として扱わない）
  const intent = normalizeInterpretation(
    await deps.ai.callTool(
      interpretCall({
        now: toIso(now),
        text: inputText,
        ...(ctx.memos.length > 0 && { memos: ctx.memos }),
        events: ctx.events.map((e) => ({
          id: e.ref,
          date: e.date === today ? 'today' : 'tomorrow',
          // 予定は第三者が書けるので、URL などを除いて渡す。オンライン会議の場所（会議の URL）は渡さない
          title: clip(e.title, 100),
          place: eventPlace(e.place),
          start: e.start,
          end: e.end,
        })),
      }),
    ),
  );
  if (intent.rejected) throw invalid('inputText', '外出の用事や買い物を入力してください');
  if (intent.date === 'other') throw invalid('inputText', '今日か明日の計画だけ作れます');

  const draft = createDraft(intent, ctx.events, now, inputText);
  draft.calendarFailed = ctx.calendarFailed || undefined;
  // AI が書いた仮定に、入力にも予定にも無い駅名があれば、その文を捨てる
  const written = [inputText, ...ctx.events.flatMap((e) => [e.title, e.place ?? ''])].join('\n');
  draft.assumptions = draft.assumptions.filter((text) => !hasUnknownStation(text, [], written));
  if (draft.errands.length + draft.stops.length === 0) {
    throw invalid('inputText', '用事や買い物を読み取れませんでした。内容を確認してください');
  }
  const purchaseItems = draft.stops
    .map((stop, index) => ({ sourceId: stop.id, items: intent.stops[index]?.items ?? [] }))
    .filter((p) => p.items.length > 0);
  const sessions: Session[] = [
    {
      sessionType: 'intent',
      inputSummary: `入力 ${[...inputText].length}文字／メモ ${ctx.memos.length}件／予定 ${ctx.events.length}件`,
      outputSummary: `用事 ${intent.errands.length}件、立寄り ${intent.stops.length}件`,
      judgmentResult: `対象日 ${intent.date === 'tomorrow' ? '明日' : '今日'}／移動 ${draft.mode}`,
    },
  ];

  if (needsSelection(draft)) {
    draft.pending = { kind: 'selection', question: '計画に入れる予定を選んでください' };
    return {
      status: 'clarifying',
      draft,
      questions: 0,
      assumptions: assumptionsOf(draft),
      warnings: calendarWarning(draft),
      purchaseItems,
      sessions,
    };
  }
  return { ...(await advance(deps, ctx, draft, 0, inputText, sessions)), purchaseItems };
}

/** 確認への回答：回答を下書きに反映して進める */
export async function answerPlan(
  deps: PlannerDeps,
  ctx: PlanContext,
  plan: Pick<Plan, 'draft' | 'clarificationCount' | 'inputText'>,
  request: ClarifyAnswer,
): Promise<Outcome> {
  const draft = structuredClone(plan.draft) as Draft;
  const pending = draft.pending;
  if (!pending) throw conflict('STATE_MISMATCH', '確認中の計画ではありません');
  // 設定が変わっていれば、使えなくなった予定を落とす（確認の対象が落ちたら、回答は反映せずに進む）
  reconcile(draft, ctx);

  const errand = draft.errands.find((e) => e.id === pending.errandId);
  let summary: string;
  if (pending.kind === 'selection') {
    if (!request.selectedIds) throw invalid('selectedIds', '必須の項目です');
    applySelection(draft, { ...request, selectedIds: request.selectedIds });
    summary = `予定の一覧：用事 ${selectedErrands(draft).length}件、立寄り ${selectedStops(draft).length}件`;
  } else if (pending.kind === 'place' && request.selectedIds?.length === 1 && !request.answer) {
    if (errand && ctx.home) applyPlaceChoice(draft, request.selectedIds[0] ?? '', ctx.home);
    summary = '場所の候補から選択';
  } else if (request.answer) {
    if (errand) {
      const current = {
        place: errand.place ?? null,
        startTime: timeOf(errand.start),
        endTime: timeOf(errand.end),
      };
      const patch = await deps.ai.callTool(
        patchCall({
          now: toIso(deps.now()),
          errand: { title: errand.title, ...current },
          question: pending.question,
          answer: request.answer,
        }),
      );
      // 用事のいまの値を写しただけの項目は、回答から分かったことではないので、反映の前に消す
      const fresh = normalizePatch(current, patch);
      // 出発から開始を決める用事の「何時ごろまでか」に、長さで答えた（「1時間くらい」）：開始が未定なので、
      // AI は終了の時刻を正しく作れない。AI が開始を読まなかったときは、プログラムが回答から長さ（分）を読む。
      // 長さが読めたら、AI が返した終了（「現在＋1時間」のような、長さから作った時刻かもしれない）は捨てる。
      // 時刻の書き方がある回答（「11時まで」）は、長さとして読まないので、いままでどおり AI の終了を使う
      const length =
        pending.missing?.includes('end') && !fresh.startTime && errand === floatingErrand(draft)
          ? durationIn(request.answer)
          : undefined;
      applyPatch(draft, errand.id, length ? { ...fresh, endTime: null } : fresh);
      if (length) errand.minutes = length;
    }
    summary = `自由入力 ${[...request.answer].length}文字`;
  } else {
    throw invalid('answer', '必須の項目です');
  }
  delete draft.pending;
  const sessions: Session[] = [
    { sessionType: 'clarify', inputSummary: summary, outputSummary: `確認：${pending.kind}` },
  ];
  return advance(deps, ctx, draft, plan.clarificationCount, plan.inputText, sessions);
}

export interface Revision {
  instruction: string;
  /** 画面が保持している品目（立寄りの ID ごと）。AI①に渡すだけで、保存しない */
  purchaseItems?: { sourceId: string; items: string[] }[];
}
type Completed = Pick<Plan, 'draft' | 'clarificationCount' | 'inputText'>;

/** 用事・立寄りが 0 件になるときの文。「計画を削除」は、行動計画結果画面のボタンの名前 */
export const NO_ITEMS_REVISION =
  '用事・立寄りがすべて無くなる修正はできません。外出を中止する場合は、「計画を削除」を押してください';
export const LAST_ITEM_DELETION =
  '最後の用事・立寄りは削除できません。外出を中止する場合は、「計画を削除」を押してください';

/** 修正：修正指示を読み取り（AI①）、下書きに反映して作り直す。計画が完成しなければ、何も変えない */
export async function revisePlan(
  deps: PlannerDeps,
  ctx: PlanContext,
  plan: Completed,
  request: Revision,
): Promise<Outcome> {
  const now = deps.now();
  const draft = structuredClone(plan.draft) as Draft;
  reconcile(draft, ctx);
  const date = draft.date === jstDate(now) ? 'today' : 'tomorrow';
  const stops = selectedStops(draft);
  const started = startedErrands(draft, now);
  const kept = (request.purchaseItems ?? []).filter((p) => stops.some((s) => s.id === p.sourceId));
  const current = selectedErrands(draft);
  // 家を出る時刻から開始を決めている用事。計算した開始・終了は、利用者が決めた時刻ではないので、読み取りに渡さない
  // （AI が開始を返したら「開始の時刻の指定」として扱い、出発の固定をやめる）
  const floating = floatingErrand(draft);
  // 予定（カレンダー・ルーティン）は読み直さない
  const intent = normalizeInterpretation(
    await deps.ai.callTool(
      interpretCall({
        now: toIso(now),
        text: request.instruction,
        events: [],
        current: {
          date,
          mode: draft.mode,
          errands: current.map((e) => ({
            id: e.id,
            title: e.title,
            kind: e.kind,
            place: e.place ?? null,
            placeIsSpecific: e.specific,
            startTime: e === floating ? null : timeOf(e.start),
            // 利用者が書いた終了（endFixed）は、いまの値として渡す。隠すのは、計算した終了だけ
            endTime: e === floating && !e.endFixed ? null : timeOf(e.end),
          })),
          stops: stops.map(({ id, category, chain, perishable, timing, timingErrandId }) => ({
            id,
            category,
            chain: chain ?? null,
            perishable,
            timing: timing ?? null,
            // どの用事の前後か：プログラムが振った用事の ID（いまの計画にある用事だけ）
            timingRef: current.some((e) => e.id === timingErrandId) ? timingErrandId : null,
          })),
          purchaseItems: Object.fromEntries(kept.map((p) => [p.sourceId, p.items])),
        },
      }),
    ),
  );
  if (intent.rejected) throw invalid('instruction', '計画の修正の内容を入力してください');
  // 修正の前の、場所へ行く用事の最初と最後（立寄りの置き場所を引き継げるかを、あとで確かめる）
  const visitsBefore = selectedErrands(draft).filter((e) => e.at === 'place' && e.spot);
  const revised = applyRevision(draft, intent, request.instruction, plan.inputText);
  // 場所の指定の否定（「本屋は家の近くでなくていい」）で否定された地点は、この修正の 1 回だけ、候補から外す
  // （下書きには持たない。次の修正からは、置き場所の引き継ぎで、新しい地点に留まる）
  const keep = {
    firstId: visitsBefore[0]?.id,
    lastId: visitsBefore.at(-1)?.id,
    avoid: revised.avoided,
  };
  refuseStarted(draft, started, now);
  if (intent.date && intent.date !== date) {
    revised.warnings.push('対象日は変更できません。日付はそのままで作り直しました');
  }
  if (selectedErrands(draft).length + selectedStops(draft).length === 0) {
    // 「今日の外出は中止」「全部やめる」のように、すべてを取りやめる修正。修正ではできないので、
    // 画面の「計画を削除」（DELETE /agent/plans/{planId}）を案内する
    throw invalid('instruction', NO_ITEMS_REVISION);
  }
  const sessions: Session[] = [
    {
      sessionType: 'intent',
      inputSummary: `修正 ${[...request.instruction].length}文字`,
      outputSummary: `用事 ${intent.errands.length}件、立寄り ${intent.stops.length}件、取りやめ ${intent.removedIds.length}件`,
    },
  ];
  const text = `${plan.inputText}\n${request.instruction}`;
  const outcome = await advance(
    deps,
    ctx,
    draft,
    plan.clarificationCount,
    text,
    sessions,
    'assume',
    keep,
  );
  if (outcome.status !== 'completed') {
    throw invalid('instruction', outcome.warnings.at(-1) ?? '計画を作れませんでした');
  }
  // 品目：AI が品目を返した立寄りはその品目、それ以外は画面が持っていた品目
  const items = new Map([
    ...kept.map((p) => [p.sourceId, p.items] as const),
    ...intent.stops.flatMap((stop, index) =>
      stop.items.length > 0 ? [[revised.stopIds[index] ?? '', stop.items] as const] : [],
    ),
  ]);
  return {
    ...outcome,
    warnings: [...revised.warnings, ...outcome.warnings],
    purchaseItems: selectedStops(draft)
      .map((s) => ({ sourceId: s.id, items: items.get(s.id) ?? [] }))
      .filter((p) => p.items.length > 0),
  };
}

/**
 * 項目の削除：元の用事・立寄り（sourceId）を下書きから外して作り直す。
 * 立寄りの削除なら、残りの店と判断文をそのまま使う。用事の削除なら、店の候補から取り直す
 */
export async function removeItem(
  deps: PlannerDeps,
  ctx: PlanContext,
  plan: Completed,
  sourceId: string | null,
): Promise<Outcome> {
  const refuse = (message: string) => conflict('NOT_DELETABLE', message);
  if (!sourceId) throw refuse('出発・移動・帰宅の項目は削除できません');
  const draft = structuredClone(plan.draft) as Draft;
  const before = JSON.stringify(draft.errands);
  const now = deps.now();
  const started = startedErrands(draft, now);
  reconcile(draft, ctx);
  removeFromDraft(draft, new Set([sourceId]));
  refuseStarted(draft, started, now);
  if (selectedErrands(draft).length + selectedStops(draft).length === 0) {
    throw refuse(LAST_ITEM_DELETION);
  }
  // 用事が変わらなければ（立寄りの削除で、設定の変更で落ちた予定も無い）、店を選び直さない
  const mode = JSON.stringify(draft.errands) === before ? 'reuse' : 'assume';
  const outcome = await advance(
    deps,
    ctx,
    draft,
    plan.clarificationCount,
    plan.inputText,
    [],
    mode,
  );
  if (outcome.status !== 'completed') throw refuse('この項目を削除すると、計画を作れません');
  return outcome;
}

/** すでに始まっている用事の ID。作り直すと、いまから向かう計画になってしまう */
const startedErrands = (draft: Draft, now: Date) =>
  selectedErrands(draft)
    .filter((e) => e.start && Date.parse(e.start) <= now.getTime())
    .map((e) => e.id);
/** 始まっていた用事が、始まったまま（開始を別の過ぎた時刻に変えただけでも）残っていたら 409 */
function refuseStarted(draft: Draft, started: string[], now: Date): void {
  if (startedErrands(draft, now).some((id) => started.includes(id))) {
    throw conflict(
      'PLAN_EXPIRED',
      'すでに始まっている用事があるため、作り直せません。新しく計画を作ってください',
    );
  }
}

const calendarWarning = (draft: Draft) =>
  draft.calendarFailed
    ? ['カレンダーの予定を取得できなかったため、予定なしで計画を作りました']
    : [];

/**
 * 場所の確定から、組み立てまで。
 * mode：ask＝足りない項目を質問する／assume＝質問せず仮定で埋める（修正・削除）／
 * reuse＝assume に加えて、下書きの店と判断文をそのまま使う（立寄りの削除。AI を呼ばない）
 */
async function advance(
  deps: PlannerDeps,
  ctx: PlanContext,
  draft: Draft,
  asked: number,
  inputText: string,
  sessions: Session[],
  mode: 'ask' | 'assume' | 'reuse' = 'ask',
  /**
   * 修正（revise）のときだけ渡す：修正の前の、場所へ行く用事の最初と最後の ID。
   * 渡すと、前から計画に入っていた立寄りを、前と同じ置き場所の候補に絞る（下の「置き場所を引き継ぐ」）
   */
  keep?: { firstId?: string; lastId?: string; avoid?: ReadonlyMap<string, string> },
): Promise<Outcome> {
  const now = deps.now();
  const home = ctx.home;
  if (!home) throw conflict('HOME_NOT_SET', '自宅の住所を設定してください');
  const warnings = calendarWarning(draft);
  const outcome = (status: Outcome['status'], questions = asked): Outcome => ({
    status,
    draft,
    questions,
    assumptions: assumptionsOf(draft),
    warnings,
    sessions,
  });

  // 締め切りを過ぎていたら、外部の呼び出しを始めない（入口は応答を返し終えていて、結果は捨てられる）
  const checkDeadline = () => {
    if (deps.remainingMs() <= 0) throw new ExternalApiError('agent', 'deadline', 'timeout');
  };

  // 場所の確定：固有の名称で、検索で見つかれば、その先頭を使う。それ以外は候補として残す。
  // 検索の先頭が、施設ではなく地域（「新宿」→「新宿区」）のときは、AI が固有と読んだかによらず、プログラムが分ける：
  // - 件名に施設の語がある（「病院」）：「地名＋その語」で探し直し、その結果を候補に出す（区の名前を候補にしない）
  // - 施設の語が無く（「飲み会」）、結果の名前が、書かれた地名か、それに「区」を付けたもの（areaName）：
  //   確認なしで、その地域の代表点を使う（F4）。名前は、Google の名前から作ったものだけ（AI の文字列は使わない）
  // - それ以外（都道府県・市の大きさ、名前が合わない）：下の、いままでどおりの扱い（地域の印は付けない）
  checkDeadline();
  const candidates = new Map<string, Spot[]>();
  // 候補・いままでどおりの扱いで使う場所には、地域の印を残さない（印は、仮定「中心付近として…」を出すためのもの）
  const plain = ({ area: _area, ...spot }: Spot): Spot => spot;
  await Promise.all(
    selectedErrands(draft)
      .filter((e) => e.at === 'place' && !e.spot && e.place)
      .map(async (errand) => {
        const place = errand.place ?? '';
        const found = await findPlaces(deps.maps, place, home);
        const [first] = found;
        if (first?.area) {
          const facility = facilityIn(errand.title);
          if (facility) {
            // 検索が 1 回増えるので、始める前に、締め切りを確かめる
            checkDeadline();
            const again = await findPlaces(deps.maps, `${place} ${facility}`, home);
            const facilities = again.filter((s) => !s.area);
            candidates.set(errand.id, (facilities.length > 0 ? facilities : found).map(plain));
            return;
          }
          const name = areaName(place, first.name);
          if (name) return setSpot(errand, { ...first, name }, home);
        }
        if (errand.specific && first) setSpot(errand, plain(first), home);
        else candidates.set(errand.id, found.map(plain));
      }),
  );

  // 確認（2回まで）。上限に達したら、残りは仮定で埋める
  // 出発から開始を決める用事は、確認・仮定の前に決める（仮定で開始を置いた結果、あとから対象になることはない）
  const floatingAtFirst = floatingErrand(draft);
  const pending = nextPending(draft, candidates, now);
  if (pending && mode === 'ask' && asked < MAX_QUESTIONS) {
    draft.pending = pending;
    sessions.push({
      sessionType: 'clarify',
      inputSummary: `質問 ${asked + 1}回目`,
      outputSummary: `確認：${pending.kind}`,
      judgmentResult: `不足 ${(pending.missing ?? ['place']).join('・')}`,
    });
    return outcome('clarifying', asked + 1);
  }
  if (pending) warnings.push(...assume(draft, candidates, now, home));

  const priority = ctx.user.priorityCondition as Priority;
  const travel = deps.travel({
    walkingSpeed: ctx.user.walkingSpeed as 'slow' | 'normal' | 'fast',
    priority,
  });
  // 家を出る時刻から開始を決める用事（「9時に家を出て病院に行く」）：その時刻に出るとして、仮の開始・終了を置く。
  // 店の営業時間の判定と判断（AI②）は、この仮の時刻で行い、組み立てが、実際の到着で置き直す
  // ほかの用事の開始を仮定で置いたとき（質問の上限のあと、修正で時刻の無い用事を足したとき）は、出発を固定しない
  const settled = floatingErrand(draft);
  const floating = settled === floatingAtFirst ? settled : undefined;
  let fixedDeparture: Date | undefined;
  // 利用者が書いた終了（「12時まで」）。概算の到着では捨てず、実際の到着で、使えるかどうかを決める
  let writtenEnd: string | undefined;
  const departureNotes: string[] = [];
  if (floating?.spot && draft.shoppingTime) {
    // 指定の時刻が過ぎていれば、今日は「現在＋準備時間」に出る（買い物だけの外出と同じ決め方）
    fixedDeparture = shoppingStartOf({
      now,
      date: draft.date,
      shoppingTime: draft.shoppingTime,
      preparationMinutes: ctx.user.preparationTimeMinutes,
      errands: [],
    });
    if (jstTime(fixedDeparture) !== draft.shoppingTime) {
      departureNotes.push(`出発を ${jstTime(fixedDeparture)} と仮定しました`);
    }
    // 移動の時間は、ここでは概算（外部 API は呼ばない）
    const rough = await travel({
      from: home,
      to: floating.spot.location,
      mode: draft.mode,
      departAt: fixedDeparture,
      offline: true,
    });
    if (floating.endFixed || !floating.start) writtenEnd = floating.end;
    placeFloating(floating, new Date(fixedDeparture.getTime() + rough.minutes * 60_000), {
      provisional: true,
    });
    // 概算の到着が、書かれた終了以後だった（仮の終了を置いた）：実際の到着で決めるまで、書かれた終了を覚えておく
    if (floating.end === writtenEnd) writtenEnd = undefined;
  }

  const errands = selectedErrands(draft);
  const stops = selectedStops(draft);
  if (errands.length + stops.length === 0) {
    warnings.push('計画に入れられる用事・立寄りがありません');
    return outcome('error');
  }

  // 家を出る時刻が書かれていても、出発を固定しなかったとき（用事の開始が決まっている、開始の無い用事が2件以上ある、
  // 出発より前に始まる用事がある（出発までに終わる、自宅で迎える用事を除く）、開始を仮定で置いた）は、いままでどおり開始から逆算する。理由は1つではないので、文では限定しない
  if (draft.shoppingTime && !fixedDeparture && errands.some((e) => e.at === 'place' && e.spot)) {
    warnings.push(
      `家を出る時刻（${draft.shoppingTime}）は使わず、用事の開始の時刻から逆算しました`,
    );
  }
  let slots = draft.slots ?? [];
  let candidateCount = 0;
  // 項目の削除で用事が変わらないとき（reuse）は、下書きの店と判断をそのまま使う
  if (mode !== 'reuse') {
    // 店の候補：自宅・最初の用事・最後の用事の周辺。前後の指定が間の用事を指す立寄りは、その用事の周辺も
    checkDeadline();
    const visits = errands.filter((e) => e.at === 'place' && e.spot);
    const first = visits[0];
    const last = visits.at(-1);
    const time = (iso: string | undefined, minutes = 0) =>
      new Date(Date.parse(iso ?? '') + minutes * 60_000);
    const shopping = shoppingStartOf({
      now,
      date: draft.date,
      shoppingTime: draft.shoppingTime,
      preparationMinutes: ctx.user.preparationTimeMinutes,
      errands: errands.map((e) => ({ start: time(e.start), end: time(e.end) })),
    });
    const anchorOf = (e: DraftErrand): StoreAnchor[] =>
      e.spot
        ? [{ id: e.id, location: e.spot.location, before: time(e.start), after: time(e.end) }]
        : [];
    // 前後の指定が指す用事（「歯医者のあと」の歯医者）。場所へ行く用事が2件以上のときだけ使う
    // （1件なら、前後の向きだけで区間が決まる）。指す用事が選ばれていない・場所へ行かないなら、指定なしと同じ
    const targets = new Map<string, DraftErrand>();
    for (const stop of stops) {
      const target =
        visits.length >= 2 && stop.timing && stop.timingErrandId
          ? visits.find((e) => e.id === stop.timingErrandId)
          : undefined;
      if (target) targets.set(stop.id, target);
    }
    const aimedAt = (errand: DraftErrand) =>
      stops.filter((s) => targets.get(s.id) === errand).map((s) => s.id);
    const anchors: StoreAnchor[] = [
      {
        id: 'home',
        location: home,
        // 自宅の近くに寄る時刻の目安：最初の用事の1時間前と、最後の用事の30分後
        before: first ? time(first.start, -60) : shopping,
        after: last ? time(last.end, 30) : shopping,
      },
      ...(first ? anchorOf(first) : []),
      ...(last && last !== first ? anchorOf(last) : []),
      // 最初でも最後でもない用事は、それを指す立寄りでだけ探す（検索は、指す立寄り1件につき1回増える）
      ...visits
        .filter((e) => e !== first && e !== last && aimedAt(e).length > 0)
        .flatMap((e) => anchorOf(e).map((anchor) => ({ ...anchor, only: aimedAt(e) }))),
    ];
    // 場所の指定（「家の近くの花屋にして」）が使える立寄りの、指定の地点：自宅、または、いまの最初・最後の用事。
    // 指す用事が外れた・最初でも最後でもなくなったときは、使わない（そこでは店を探していない。値は下書きに残す）
    const placeOf = (stop: DraftStop): string | undefined =>
      stop.near !== undefined &&
      (stop.near === 'home' || stop.near === first?.id || stop.near === last?.id)
        ? stop.near
        : undefined;
    // 用事を指す立寄りは、その用事のすぐ前後に寄れる店を、ポイント優先・件数の制限より先に探す。
    // 場所の指定がある立寄りは、指定の地点の店を、先に探す（前後の指定があれば、その向きで寄れる店）
    const searched = stops.map((stop) => {
      const target = targets.get(stop.id);
      const place = placeOf(stop);
      return {
        id: stop.id,
        category: stop.category,
        chain: stop.chain,
        // 一覧に無い店を探す言葉（検索語にだけ使う。判断（AI②）には渡さない）
        // 品目で探すときは、入力文から切り出す（品目の文字は、下書きに持たない）
        word: searchWordOf(stop, inputText),
        // 先に探す置き方：場所の指定、その次に、指す用事のすぐ前後（指定の地点に寄れる店が無いとき）
        prefer: [
          ...(place ? [{ anchors: [place], ...(stop.timing && { timing: stop.timing }) }] : []),
          ...(target && stop.timing
            ? [
                {
                  timing: stop.timing,
                  anchors: targetAnchors({
                    timing: stop.timing,
                    targetId: target.id,
                    firstId: first?.id,
                    lastId: last?.id,
                  }),
                },
              ]
            : []),
        ],
      };
    });
    const found = await findStores(deps.maps, searched, anchors, {
      programs: ctx.programs,
      pointsFirst: priority === 'points',
    });
    /**
     * 前の置き場所（anchor・when）を引き継いでよい立寄りか。
     * - 修正である（keep がある）。前の置き場所がある（この修正で前後の指定が変わった立寄りは、
     *   applyRevision が置き場所を消している）
     * - 前の置き方が、いまの前後の指定と合っている（前に指定どおりに置けなかった立寄りは、選び直す）。
     *   組み立てで、営業時間のために「前」から「後」に回された立寄り（movedLater）も、選び直す
     * - 前の地点が、いまも同じ役割の地点である：自宅、または、修正の前も後も最初（最後）の用事。
     *   用事が外れた・順番が変わったら、引き継がない
     * - 生鮮品は、前の置き場所が帰宅の近く（自宅か最後の用事の、後）のときだけ（生鮮品の決まりを先に守る。
     *   指定が「後」の生鮮品も、帰宅の近くに寄れる店ができたら、そこへ替えられるようにする）。
     *   指定が「前」の生鮮品だけは除く（帰宅の近くには置けない指定なので、引き継いでよい）
     */
    const keepsPlace = (stop: DraftStop): boolean => {
      const { anchor, when } = stop;
      if (!keep || !anchor || !when) return false;
      if (stop.movedLater || (stop.timing && stop.timing !== when)) return false;
      const edge = anchor === first?.id || anchor === last?.id;
      const same =
        (anchor === first?.id) === (anchor === keep.firstId) &&
        (anchor === last?.id) === (anchor === keep.lastId);
      if (anchor !== 'home' && !(edge && same)) return false;
      const late = (anchor === 'home' || anchor === last?.id) && when === 'after';
      return !(stop.perishable && stop.timing !== 'before' && last !== undefined && !late);
    };
    // 立寄りごとの候補。前後の指定が用事を指していれば、その用事のすぐ前後に置ける候補だけに絞る
    // （AI は、絞った中から店を選ぶだけ）。そこに寄れる店が無ければ、絞らずに、あとで注意を出す
    // 場所の指定がある立寄りは、まず、指定の地点の候補だけにする（前後の指定があれば、その向きで寄れる候補だけ）。
    // 指す用事での絞り込み・置き場所の引き継ぎより、書かれた場所の指定を優先する。前後の指定の向きは、先に守る。
    // 指定の地点に寄れる店が無ければ、絞らずに（いままでどおりに）計画して、注意を出す
    const offered = new Map<string, typeof found.candidates>();
    const missedTargets = new Set<string>();
    const atPlace = new Set<string>();
    const missedPlaces = new Set<string>();
    // 場所の指定の否定（この修正で否定された地点）：その地点の候補を外して選ばせる。外すと 0 件になる・
    // 前後の指定の向きで寄れる候補が残らないなら、
    // 外さずに注意を出す。前の置き場所が否定された地点でも、残りに同じ地点の候補が無いので、引き継ぎは掛からない
    const avoided = new Set<string>();
    const stuck = new Map<string, string>();
    for (const stop of stops) {
      const every = found.candidates.filter((c) => c.stopId === stop.id);
      const denied = keep?.avoid?.get(stop.id);
      const valid =
        denied !== undefined && (denied === 'home' || denied === first?.id || denied === last?.id);
      const rest = valid ? every.filter((c) => c.anchor !== denied) : every;
      // 外したあとに、前後の指定の向きで寄れる候補が残らないなら、外さない（向きを先に守る）
      const fits = (list: typeof every) =>
        list.length > 0 && (!stop.timing || list.some((c) => c.when.includes(stop.timing!)));
      const away = !valid || fits(rest) || !fits(every) ? rest : [];
      if (valid && away.length > 0 && away.length < every.length) avoided.add(stop.id);
      else if (valid && away.length === 0 && every.length > 0) stuck.set(stop.id, denied!);
      const all = away.length > 0 ? away : every;
      const place = placeOf(stop);
      const here = place
        ? all.filter((c) => c.anchor === place && (!stop.timing || c.when.includes(stop.timing)))
        : [];
      if (here.length > 0) atPlace.add(stop.id);
      else if (place && all.length > 0) missedPlaces.add(stop.id);
      const target = here.length > 0 ? undefined : targets.get(stop.id);
      const near =
        target && stop.timing
          ? targetOptions({
              timing: stop.timing,
              targetId: target.id,
              candidates: all,
              firstId: first?.id,
              lastId: last?.id,
            })
          : [];
      if (target && near.length === 0 && all.length > 0) missedTargets.add(stop.id);
      const pool = here.length > 0 ? here : near.length > 0 ? near : all;
      // 置き場所を引き継ぐ（修正のときだけ）：前から計画に入っていた立寄りは、前と同じ置き場所
      // （どの地点の近くか・前後）に寄れる候補があれば、その中からだけ選ばせる（店は、選び直す）。
      // 修正のたびに、判断（AI②）が別の地点（自宅の近く ⇔ 用事の近く）を選び直さないようにする。
      // 同じ置き場所に候補が無ければ、絞らない（いままでどおり）
      // 前後も引き継ぐ：候補の前後を、前の前後 1 つだけにして渡す（前後の指定が無い立寄りでも、
      // AI が逆の前後を返したら、settleStopover が前の前後に直す）
      const same = keepsPlace(stop)
        ? pool
            .filter((c) => c.anchor === stop.anchor && c.when.includes(stop.when!))
            .map((c) => ({ ...c, when: [stop.when!] }))
        : [];
      offered.set(stop.id, same.length > 0 ? same : pool);
    }
    const shown = stops.flatMap((stop) => offered.get(stop.id) ?? []);

    // 判断（AI②）。形が合わない出力は、時間が残っていれば1回だけやり直す
    const decide = () =>
      deps.ai.callTool(
        decideCall({
          now: toIso(now),
          mode: draft.mode,
          priority,
          errands: errands.map((e) => ({
            id: e.id,
            title: e.title,
            kind: e.kind,
            at: e.at,
            place: e.spot?.name ?? null,
            start: timeOf(e.start),
            end: timeOf(e.end),
          })),
          stops: stops.map(({ id, category, chain, perishable, timing }) => ({
            id,
            category,
            chain: chain ?? null,
            perishable,
            timing: timing ?? null,
          })),
          candidates: shown.map((c) => ({
            stopId: c.stopId,
            candidate: c.candidate,
            anchor: c.anchor,
            when: c.when,
            name: c.store.name,
            distanceMeters: c.distanceMeters,
            point: c.store.pointProgramCode ?? null,
          })),
        }),
      );
    checkDeadline();
    const decisions = await decide().catch((error: unknown) => {
      // 途中で切れた出力（max_tokens）などは、やり直しても同じなので対象にしない
      const retry =
        error instanceof ExternalApiError &&
        error.message.includes(SHAPE_MISMATCH) &&
        deps.remainingMs() > 6000;
      if (retry) return decide();
      throw error;
    });

    // 選択の検証：候補に無い番号は使わない。AI が選ばなかった立寄りは、最初の候補（置く場所ごとの最寄り）にする
    const logged = (candidate?: string) =>
      candidate === undefined ? null : /^c\d+$/.test(candidate) ? candidate : 'invalid';
    deps.log?.(
      {
        stops: stops.map((stop) => ({
          id: stop.id,
          category: stop.category,
          candidates: found.candidates.filter((c) => c.stopId === stop.id).length,
          // どの用事の前後かの指定があるか（用事の ID・件名は出さない）と、判断に渡した候補の件数
          target: targets.has(stop.id),
          offered: offered.get(stop.id)?.length ?? 0,
          // 場所の指定の種類（自宅か用事か。用事の ID・件名は出さない）と、指定の地点の候補に絞れたか
          place: stop.near === undefined ? null : stop.near === 'home' ? 'home' : 'errand',
          placeMet: atPlace.has(stop.id),
          // 場所の指定の否定で、否定された地点の候補を外したか（地点・ID は出さない）
          avoided: avoided.has(stop.id),
          // 候補から落ちた理由の内訳（件数だけ。店名・検索語は出さない）
          ...found.stats[stop.id],
          // AI が番号の代わりに店名などを書いても、ログには出さない
          chosen: logged(decisions.stopovers.find((s) => s.stopId === stop.id)?.candidate),
        })),
      },
      'stopover selection',
    );
    const used = new Set<string>();
    for (const stop of stops) {
      const mine = offered.get(stop.id) ?? [];
      // 候補と前後を決める：AI の選択を、入力文に書かれた前後の指定（timing）と、生鮮品の決まりで確かめる
      const settled = settleStopover({
        stop,
        choice: decisions.stopovers.find((s) => s.stopId === stop.id),
        candidates: mine,
        firstId: first?.id,
        lastId: last?.id,
      });
      delete stop.options;
      delete stop.placementNote;
      delete stop.nearNote;
      if (!settled) {
        // 外した立寄りは、件数の上限に数えない
        stop.selected = false;
        warnings.push(
          found.failedStopIds.includes(stop.id)
            ? `店を検索できなかったため、「${stopLabel(stop)}」への立寄りを外しました`
            : `寄れる店が見つからなかったため、「${stopLabel(stop)}」への立寄りを外しました`,
        );
        continue;
      }
      const { picked, when } = settled;
      // 置き方についての注意。下書きにも持ち、店と判断をそのまま使う作り直し（reuse）でも出す
      let note: string | undefined;
      if (settled.unmet === 'perishable' && atPlace.has(stop.id)) {
        // 場所の指定で絞った生鮮品：帰宅の近くに置けなくても、書かれた場所の指定を優先した
        note = `「${stopLabel(stop)}」は、ご指定のとおり${nearLabel(draft, stop.near!)}の近くで寄る計画です（生鮮品にご注意ください）`;
      } else if (settled.unmet === 'perishable') {
        note = `「${stopLabel(stop)}」は、最後の用事の後に寄れる店が見つからなかったため、その前に寄る計画です（生鮮品にご注意ください）`;
      } else if (missedTargets.has(stop.id)) {
        // 指す用事のすぐ前後に寄れる店が無かった（このあとは、前後の向きだけを見ている）。
        // 向きも守れなかったときは「別の順番で」、向きは守れたときは「別の場所で」
        note = `「${stopLabel(stop)}」は、「${targets.get(stop.id)?.title ?? '用事'}」の${stop.timing === 'before' ? '前' : '後'}に寄れる店が見つからなかったため、別の${settled.unmet === 'timing' ? '順番' : '場所'}で寄る計画です${settled.caution ? '（生鮮品にご注意ください）' : ''}`;
      } else if (settled.unmet === 'timing') {
        note = `「${stopLabel(stop)}」は、${stop.timing === 'before' ? '用事の前' : '用事の後'}に寄れる店が見つからなかったため、別の順番で寄る計画です${settled.caution ? '（生鮮品にご注意ください）' : ''}`;
      } else if (settled.caution === 'perishable') {
        // 生鮮品でも、書かれた前後の指定を優先した（帰宅の近くではないところで買う）
        note = `「${stopLabel(stop)}」は、ご指定のとおり${stop.timing === 'before' ? '用事の前' : '用事の後'}に寄る計画です（生鮮品にご注意ください）`;
      }
      if (note) warnings.push(note);
      // 場所の指定の地点に、寄れる店が無かった（ほかの注意があれば、両方出す）
      const denied = stuck.get(stop.id);
      const nearNote = missedPlaces.has(stop.id)
        ? `「${stopLabel(stop)}」は、${nearLabel(draft, stop.near!)}の近くに寄れる店が見つからなかったため、別の場所で寄る計画です`
        : denied !== undefined
          ? // 否定された地点のほかに、寄れる店が無かった
            `「${stopLabel(stop)}」は、${nearLabel(draft, denied)}の近く以外に寄れる店が見つからなかったため、${nearLabel(draft, denied)}の近くで寄る計画です`
          : undefined;
      if (nearNote) warnings.push(nearNote);
      const { anchor } = picked;
      const options = [
        picked,
        ...mine.filter((c) => c !== picked && c.anchor === anchor && c.when.includes(when)),
      ].map((c) => c.store);
      // ほかの立寄りと同じ店になったら、別の候補があれば、そちらを先にする
      options.sort((a, b) => Number(used.has(a.placeId)) - Number(used.has(b.placeId)));
      used.add(options[0]!.placeId);
      Object.assign(stop, {
        anchor,
        when,
        options,
        hoursUnknown: picked.hoursUnknown,
        ...(note && { placementNote: note }),
        ...(nearNote && { nearNote }),
      });
    }
    slots = decisions.slots;
    candidateCount = shown.length;
  } else {
    // 店と判断をそのまま使う：残った立寄りの、置き方についての注意も、そのまま出す
    for (const stop of stops) {
      if (stop.options?.[0] && stop.placementNote) warnings.push(stop.placementNote);
      if (stop.options?.[0] && stop.nearNote) warnings.push(stop.nearNote);
    }
  }

  // 経路の取得と組み立て。件名の「◯◯駅」が入力文にも確定した場所名にも無ければ、場所名に置き換える
  // （予定の件名・場所は利用者が登録したものなので、そのまま使い、知っている名称にも入れる）
  checkDeadline();
  const sources = [
    inputText,
    ...errands.flatMap((e) => [e.spot?.name, e.place, e.source !== 'input' && e.title]),
  ].join('\n');
  const composed = await composePlan(
    {
      now,
      date: draft.date,
      home,
      mode: draft.mode,
      errands: errands.flatMap((e): ComposeErrand[] =>
        e.start && e.end
          ? [
              {
                id: e.id,
                title:
                  e.source === 'input' && e.spot && hasUnknownStation(e.title, [], sources)
                    ? `${e.spot.name}での用事`
                    : e.title,
                kind: e.kind,
                at: e.at,
                name: e.spot?.name,
                location: e.spot?.location,
                start: new Date(e.start),
                // 概算の到着で仮の終了を置いた用事は、書かれた終了を渡す（組み立てが、実際の到着で決める）
                end: new Date((e === floating && writtenEnd) || e.end),
                ...(fixedDeparture &&
                  e === floating && {
                    floating: true,
                    fixedEnd: e.endFixed === true,
                    fallbackMinutes: defaultMinutes(e.kind),
                  }),
              },
            ]
          : [],
      ),
      stops: stops.flatMap((s) =>
        s.options && s.anchor && s.when
          ? [
              {
                id: s.id,
                category: s.category,
                anchor: s.anchor,
                when: s.when,
                options: s.options,
                // 「◯◯のあと」と指された用事の近くの店に、後で寄ると決まった：その用事の直後に寄る
                // （次の用事へ向かう直前ではなく）。下書きの値だけで決まるので、店と判断をそのまま使う作り直しでも同じ
                rightAfter:
                  s.timing === 'after' && s.when === 'after' && s.anchor === s.timingErrandId,
              },
            ]
          : [],
      ),
      homeBetween: draft.homeBetween,
      shoppingTime: draft.shoppingTime,
      ...(fixedDeparture && { fixedDeparture }),
      preparationMinutes: ctx.user.preparationTimeMinutes,
      priority,
      // 保存までの余裕（1.5秒）を残す
      retryMs: () => deps.remainingMs() - 1500,
    },
    travel,
  );
  // 出発から決めた用事の開始・終了を、組み立てた結果（実際の到着）で下書きに書き戻す
  const placed = composed.items.find((i) => i.sourceId === floating?.id);
  if (floating && fixedDeparture && placed) {
    if (writtenEnd) floating.end = writtenEnd;
    placeFloating(floating, placed.start);
  }
  for (const stop of stops) {
    // 営業時間のために後に回された立寄りに、印を付ける（次の修正で、置き場所を引き継がない）
    if (composed.laterStopIds.includes(stop.id)) stop.movedLater = true;
    else delete stop.movedLater;
    if (composed.droppedStopIds.includes(stop.id))
      Object.assign(stop, { options: undefined, selected: false });
    else if (stop.options?.[0] && stop.hoursUnknown) {
      warnings.push(
        `「${stop.options[0].name}」の営業時間を確認できませんでした。お出かけ前にご確認ください`,
      );
    }
  }
  // 立寄りがすべて外れて、何も残らなかったとき（生成回数は数えない）
  if (composed.items.length === 0) {
    warnings.push(...composed.warnings, '計画に入れられる用事・立寄りがありません');
    return outcome('error');
  }

  // 立寄りと移動のスロットは、組み立てた結果から文を作る（AI は時刻も経路も知らないので、AI の文は使わない）。
  // 残りの AI の文（判断文・仮定）は、確認の取れない駅名があれば捨てる
  const unknown = (text: string) => hasUnknownStation(text, composed.stations, sources);
  const moves = (type: SlotType) =>
    composed.items.filter((i) => i.slotType === type && i.itemType === 'move');
  const stopText = (type: SlotType) => {
    const count = composed.items.filter(
      (i) => i.slotType === type && stops.some((s) => s.id === i.sourceId),
    ).length;
    return count > 0 ? `${count}件に寄ります` : '立寄りはありません';
  };
  const firstVisit = errands.find((e) => e.at === 'place' && e.spot);
  const arrival = moves('OUTBOUND').at(-1)?.end;
  const fixed: Partial<Record<SlotId, string>> = {
    main_between:
      moves('MAIN').length > 0
        ? `移動が${moves('MAIN').length}回あります。${stopText('MAIN')}`
        : '用事の間の移動はありません',
    outbound_stops: stopText('OUTBOUND'),
    outbound_move: !arrival
      ? '往路の移動はありません'
      : !firstVisit?.start
        ? '問題はありません'
        : arrival > new Date(firstVisit.start)
          ? '最初の用事に遅れる見込みです'
          : '最初の用事に間に合う見込みです',
    return_stops: stopText('RETURN'),
    return_move: composed.return
      ? `${jstTime(composed.return)} ごろに帰宅する見込みです`
      : '復路の移動はありません',
  };
  draft.slots = slots.map(({ slot, decision }) => ({
    slot,
    decision: fixed[slot] ?? (unknown(decision) || decision === '' ? '問題はありません' : decision),
  }));
  draft.assumptions = draft.assumptions.filter((text) => !unknown(text));

  // 完成した計画に入った立寄りの、店の名前（営業時間で、第一候補から別の候補に替わることがある）
  const storeNames = new Map(
    composed.items.flatMap((item) =>
      item.itemType === 'stopover' && item.sourceId ? [[item.sourceId, item.title] as const] : [],
    ),
  );
  const assumed = assumptionsOf(draft, storeNames);
  sessions.push({
    sessionType: 'compose',
    inputSummary: `用事 ${errands.length}件、立寄り ${stops.length}件、店の候補 ${candidateCount}件`,
    outputSummary: `完成：行動項目 ${composed.items.length}件、立寄り ${stops.filter((s) => s.options).length}件`,
    judgmentResult: `注意 ${warnings.length + composed.warnings.length}件／仮定 ${assumed.length + departureNotes.length + composed.assumptions.length}件`,
  });
  return {
    ...outcome('completed'),
    composed,
    assumptions: [...assumed, ...departureNotes, ...composed.assumptions],
    warnings: [...warnings, ...composed.warnings],
  };
}

export interface SaveArgs {
  userId: string;
  inputText: string;
  /** 回答で更新する計画（新規なら undefined） */
  existing?: Plan;
  outcome: Outcome;
  /** 生成回数を数える日（日本時間の YYYY-MM-DD） */
  quotaDate: string;
  /** 1日の上限に達したときの、Retry-After の秒数 */
  retryAfterSeconds: number;
  /** 保存を終える期限（エポックミリ秒）。過ぎたら、すべて取り消す */
  saveBy: number;
  /** 生成回数に数えない（項目の削除） */
  free?: boolean;
}

/**
 * 結果を保存する（1トランザクション）。計画が完成したときは、生成回数を数える。
 * - 回答の保存は、「読んだときと同じ状態・版数」を条件にする。変わっていたら 409
 * - 生成回数が上限を超えたら、すべて取り消して 429
 * - 期限（saveBy）を過ぎたら、すべて取り消して時間切れにする（接続・ロックの待ちで、画面が諦めたあとに保存しない）
 */
export async function savePlan(db: Db, args: SaveArgs) {
  const { userId, existing, outcome } = args;
  const previousRev = (existing?.draft as Draft | null)?.rev ?? 0;
  const draft: Draft = { ...outcome.draft, rev: previousRev + 1 };
  const completed = outcome.status === 'completed';
  const values = {
    status: outcome.status,
    targetDate: draft.date,
    departureTime: outcome.composed?.departure ?? null,
    returnTime: outcome.composed?.return ?? null,
    clarificationCount: outcome.questions,
    clarificationQuestion: draft.pending?.question.slice(0, 255) ?? null,
    assumptions: outcome.assumptions,
    warnings: outcome.warnings,
    draft,
  };
  const timeout = () => new ExternalApiError('agent', 'save', 'timeout');
  const run = db.transaction(async (tx) => {
    const left = Math.ceil(args.saveBy - Date.now());
    if (left <= 0) throw timeout();
    // 1文ごとの待ちの上限（この取引の中だけ）
    await tx.execute(sql`select set_config('statement_timeout', ${String(left)}, true)`);
    const repos = repositories(tx);
    let plan: Plan | undefined;
    if (existing) {
      [plan] = await tx
        .update(planTable)
        .set(values)
        .where(
          and(
            eq(planTable.id, existing.id),
            eq(planTable.userId, userId),
            eq(planTable.status, existing.status),
            sql`(${planTable.draft}->>'rev')::int = ${previousRev}`,
          ),
        )
        .returning();
      if (!plan) throw conflict('CONCURRENT_UPDATE', '計画が同時に更新されました');
      // 修正・削除では、前の項目とスロット評価を入れ替える
      await tx.delete(planItem).where(eq(planItem.planId, plan.id));
      await tx.delete(slotEvaluation).where(eq(slotEvaluation.planId, plan.id));
    } else {
      plan = await repos.plans.create({ userId, inputText: args.inputText, ...values });
    }
    const planId = plan.id;
    const items = await repos.planItems.insertMany(
      (outcome.composed?.items ?? []).map((item, index) => ({
        planId,
        sequence: index + 1,
        slotType: item.slotType,
        itemType: item.itemType,
        title: item.title,
        startTime: item.start,
        endTime: item.end,
        locationName: item.locationName?.slice(0, 255),
        locationLatitude: item.location?.lat,
        locationLongitude: item.location?.lng,
        transportMode: item.transportMode,
        routeDetail: item.route,
        store: item.store,
        stationExit: item.stationExit?.slice(0, 255),
        boardingPosition: item.boardingPosition?.slice(0, 255),
        description: item.description,
        sourceId: item.sourceId,
      })),
    );
    if (completed) {
      await repos.slotEvaluations.insertMany(
        SLOTS.map((slot, index) => ({
          planId,
          slotType: slot.type,
          slotName: slot.name,
          evaluationOrder: index + 1,
          isEvaluated: true,
          evaluationResult: draft.slots?.find((s) => s.slot === slot.id)?.decision,
        })),
      );
    }
    for (const session of outcome.sessions)
      await repos.agentSessions.insert({ planId, ...session });
    const quota = repos.generationQuotas;
    const used = await (completed && !args.free
      ? quota.increment(userId, args.quotaDate)
      : quota.getUsedCount(userId, args.quotaDate));
    if (used > DAILY_LIMIT) throw new RateLimitedError(args.retryAfterSeconds);
    if (Date.now() >= args.saveBy) throw timeout();
    return { plan, items, used };
  });
  // DB が文を打ち切ったときも、時間切れとして返す
  return run.catch((error: unknown) => {
    throw error instanceof AppError || Date.now() < args.saveBy ? error : timeout();
  });
}
