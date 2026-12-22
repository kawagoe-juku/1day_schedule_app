/**
 * AI の出力の採点（純粋な関数）。期待値（cases.ts）に書いた項目だけを確かめる。
 */
import { refToErrandId } from '../../src/agent/draft.js';
import type { Decisions, ErrandPatch, Interpretation } from '../../src/agent/prompts.js';
import { matchesTemplate } from '../../src/agent/slots.js';
import type { DecideData, DecideExpect, InterpretExpect, PatchExpect } from './cases.js';

/** 見つかった問題。date・time・place は「日付・時刻・場所の読み違い」として数える */
export interface Problem {
  field: 'date' | 'time' | 'place' | 'count' | 'category' | 'items' | 'other';
  message: string;
}

const shown = (value: string | null) => value ?? 'なし';

/** 場所の期待値（どれかを含む。null は「場所なし」）に合うか */
const placeMatches = (actual: string | null, expected: string[] | null) =>
  expected === null ? actual === null : expected.some((part) => actual?.includes(part) ?? false);

/** 修正の読み取りに渡した、いまの計画（current）のうち、採点で使う部分 */
export interface CurrentErrands {
  errands: readonly unknown[];
}

/**
 * 立寄りの前後の指定が指す用事（timingRef）を、本番（draft.ts の createDraft・applyRevision）と同じ決まりで
 * 用事に直して、その開始時刻を返す。指していなければ null、用事に直せなければ「無い用事」。
 * - 新規：用事の ID は、読み取りの並びの順にプログラムが振る（e1、e2…。モデルが書いた id は使わない）。
 *   番号（"2"）も ID の形（"e2"）も、その並びの用事を指す
 * - 修正（current あり）：番号は、その修正で新しく足した用事（id が null）だけ。ID の形は、いまの計画の用事
 *   （取りやめたものを除く）。開始は、返された値があればそれ、無ければ current の値
 */
function pointedStart(
  ref: string | null,
  actual: Interpretation,
  current?: CurrentErrands,
): string | null {
  if (ref === null) return null;
  const started = (time: string | null | undefined) => time ?? '時刻なしの用事';
  if (!current) {
    const ids = actual.errands.map((_, index) => `e${index + 1}`);
    const id = refToErrandId(ref, ids, new Set(ids));
    return id ? started(actual.errands[ids.indexOf(id)]?.startTime) : '無い用事';
  }
  const before = new Map(
    current.errands.flatMap((e): [string, string | null][] => {
      const { id, startTime } = (e ?? {}) as { id?: unknown; startTime?: unknown };
      return typeof id === 'string' ? [[id, typeof startTime === 'string' ? startTime : null]] : [];
    }),
  );
  for (const id of actual.removedIds) before.delete(id);
  // 新しく足した用事には、いまの計画と重ならない仮の ID を振る
  const added = actual.errands.map((e, index) =>
    e.id && before.has(e.id) ? '' : `new${index + 1}`,
  );
  const id = refToErrandId(ref, added, new Set([...before.keys(), ...added.filter(Boolean)]));
  if (!id) return '無い用事';
  const index = added.indexOf(id);
  if (index >= 0) return started(actual.errands[index]?.startTime);
  return started(actual.errands.find((e) => e.id === id)?.startTime ?? before.get(id));
}

/** 読み取り（AI①）の採点。current は、修正の読み取りに渡した「いまの計画」（新規なら省く） */
export function gradeInterpret(
  actual: Interpretation,
  expect: InterpretExpect,
  current?: CurrentErrands,
): Problem[] {
  const problems: Problem[] = [];
  const add = (field: Problem['field'], message: string) => problems.push({ field, message });

  if (actual.rejected) {
    // 拒否したときは、ほかの項目が null・空になる決まり。日付・時刻・場所の読み違いとして重ねて数えない
    if (!expect.allowRejected && expect.rejected !== true) add('other', '拒否している');
    return problems;
  }
  if (expect.rejected === true) add('other', '拒否していない');
  // 日付・移動手段の null は、新規では「今日・電車」の意味
  const date = actual.date ?? 'today';
  if (expect.date !== undefined && date !== expect.date) {
    add('date', `対象日が ${expect.date} でない（${date}）`);
  }
  const mode = actual.mode ?? 'train';
  if (expect.mode !== undefined && mode !== expect.mode) {
    add('other', `移動手段が ${expect.mode} でない（${mode}）`);
  }

  if (expect.errands) {
    if (actual.errands.length !== expect.errands.length) {
      // どの用事と比べるかが決まらないので、時刻・場所は比べない
      add('count', `用事が ${actual.errands.length} 件（期待は ${expect.errands.length} 件）`);
    } else {
      const sorted = [...actual.errands].sort((a, b) =>
        (a.startTime ?? '99:99').localeCompare(b.startTime ?? '99:99'),
      );
      expect.errands.forEach((want, index) => {
        const got = sorted[index]!;
        const label = `用事${index + 1}`;
        if (want.placeIncludes !== undefined && !placeMatches(got.place, want.placeIncludes)) {
          add(
            'place',
            want.placeIncludes === null
              ? `${label}：書かれていない場所を補っている`
              : `${label}：場所が「${want.placeIncludes.join('／')}」を含まない`,
          );
        }
        if (want.placeIsSpecific !== undefined && got.placeIsSpecific !== want.placeIsSpecific) {
          add(
            'place',
            `${label}：${want.placeIsSpecific ? '固有の場所と判定していない' : '固有の場所と判定している'}`,
          );
        }
        if (want.startTime !== undefined) {
          const allowed = Array.isArray(want.startTime) ? want.startTime : [want.startTime];
          if (!allowed.includes(got.startTime)) {
            add(
              'time',
              `${label}：開始が ${allowed.map(shown).join('／')} でない（${shown(got.startTime)}）`,
            );
          }
        }
        if (want.startTimeNot !== undefined && got.startTime === want.startTimeNot) {
          add('time', `${label}：開始を ${want.startTimeNot} と読んでいる`);
        }
        if (want.endTime !== undefined && got.endTime !== want.endTime) {
          add('time', `${label}：終了が ${shown(want.endTime)} でない（${shown(got.endTime)}）`);
        }
        if (want.kind !== undefined && got.kind !== want.kind) {
          add('other', `${label}：種類が ${want.kind} でない（${got.kind}）`);
        }
        if (want.sameAs !== undefined && got.sameAs !== want.sameAs) {
          add(
            'other',
            want.sameAs === null
              ? `${label}：別の予定と同じと判定している`
              : `${label}：予定 ${want.sameAs} と同じと判定していない`,
          );
        }
      });
    }
  }

  const stops = expect.stops;
  if (stops) {
    const count = actual.stops.length;
    const range =
      typeof stops.count === 'number' ? { min: stops.count, max: stops.count } : stops.count;
    if (range && (count < range.min || count > (range.max ?? Infinity))) {
      add('count', range.max === 0 ? '書かれていない立寄りがある' : `立寄りが ${count} 件`);
    }
    const allowed = stops.categoryAnyOf;
    if (allowed) {
      const others = actual.stops.map((s) => s.category).filter((c) => !allowed.includes(c));
      if (others.length > 0) {
        add('category', `店の種類が ${allowed.join('／')} でない（${others.join('、')}）`);
      }
    }
    const perishable = actual.stops.some((s) => s.perishable);
    if (stops.perishable !== undefined && perishable !== stops.perishable) {
      add('other', stops.perishable ? '生鮮品の印が無い' : '生鮮品の印がある');
    }
    if (stops.timing !== undefined) {
      const others = actual.stops.map((s) => s.timing).filter((t) => t !== stops.timing);
      if (others.length > 0) {
        add(
          'other',
          `立寄りの前後の指定が ${shown(stops.timing)} でない（${others.map(shown).join('、')}）`,
        );
      }
    }
    if (stops.refStartTime !== undefined) {
      // 前後の指定が指す用事を、本番と同じ決まりで用事に直し、開始時刻で比べる
      const others = actual.stops
        .map((s) => pointedStart(s.timingRef, actual, current))
        .filter((time) => time !== stops.refStartTime);
      if (others.length > 0) {
        add(
          'other',
          `立寄りの前後の指定が指す用事が ${shown(stops.refStartTime)} でない（${others.map(shown).join('、')}）`,
        );
      }
    }
    const items = actual.stops.flatMap((s) => s.items);
    for (const group of stops.itemsInclude ?? []) {
      if (!items.some((item) => group.some((part) => item.includes(part)))) {
        add('items', `品目に「${group.join('／')}」が無い`);
      }
    }
    if (stops.itemsMin !== undefined && items.length < stops.itemsMin) {
      add('items', `品目が ${stops.itemsMin} つ取れていない`);
    }
  }

  if (expect.departureTime !== undefined && actual.departureTime !== expect.departureTime) {
    add(
      'time',
      `家を出る時刻が ${shown(expect.departureTime)} でない（${shown(actual.departureTime)}）`,
    );
  }
  if (expect.removedIds) {
    const got = [...new Set(actual.removedIds)].sort().join(',');
    if (got !== [...expect.removedIds].sort().join(',')) {
      add('other', `取りやめが ${expect.removedIds.join('、')} でない（${got || 'なし'}）`);
    }
  }
  return problems;
}

/** 判断（AI②）の採点。形（テンプレート・候補の番号・1立寄り1件・その候補で寄れる前後）は常に確かめる */
export function gradeDecide(actual: Decisions, data: DecideData, expect: DecideExpect): Problem[] {
  const problems: Problem[] = [];
  const add = (message: string) => problems.push({ field: 'other', message });
  const candidates = new Map(data.candidates.map((c) => [`${c.stopId}/${c.candidate}`, c]));
  const picked = (stopId: string) => actual.stopovers.filter((s) => s.stopId === stopId);

  if (!matchesTemplate(actual.slots)) add('スロットがテンプレートと一致しない');
  if (!actual.stopovers.every((s) => candidates.has(`${s.stopId}/${s.candidate}`))) {
    add('候補に無い番号を選んでいる');
  }
  if (
    actual.stopovers.length !== data.stops.length ||
    !data.stops.every((s) => picked(s.id).length === 1)
  ) {
    add('店を選んでいない（または重ねて選んだ）立寄りがある');
  }
  if (
    actual.stopovers.some((s) => {
      const candidate = candidates.get(`${s.stopId}/${s.candidate}`);
      return candidate !== undefined && !candidate.when.includes(s.when);
    })
  ) {
    add('その候補では寄れない前後（when）を選んでいる');
  }

  for (const [stopId, when] of Object.entries(expect.when ?? {})) {
    const got = picked(stopId)[0]?.when;
    if (got !== when) add(`立寄り ${stopId} が ${when} でない（${got ?? '選択なし'}）`);
  }
  for (const [stopId, anchor] of Object.entries(expect.anchor ?? {})) {
    const choice = picked(stopId)[0];
    const got = choice && candidates.get(`${choice.stopId}/${choice.candidate}`)?.anchor;
    if (got !== anchor) {
      add(`立寄り ${stopId} の場所が ${anchor} の近くでない（${got ?? '選択なし'}）`);
    }
  }
  const chosen = actual.stopovers.flatMap((s) => {
    const candidate = candidates.get(`${s.stopId}/${s.candidate}`);
    return candidate ? [candidate] : [];
  });
  if (expect.pickHasPoint && !(chosen.length > 0 && chosen.every((c) => c.point !== null))) {
    add('ポイントの対象でない候補を選んでいる');
  }
  if (expect.pickNearest) {
    const nearest = (stopId: string) =>
      Math.min(...data.candidates.filter((c) => c.stopId === stopId).map((c) => c.distanceMeters));
    if (!(chosen.length > 0 && chosen.every((c) => c.distanceMeters === nearest(c.stopId)))) {
      add('最も近い候補を選んでいない');
    }
  }
  return problems;
}

/** 差分の読み取りの採点 */
export function gradePatch(actual: ErrandPatch, expect: PatchExpect): Problem[] {
  const problems: Problem[] = [];
  if (expect.placeIncludes !== undefined && !placeMatches(actual.place, expect.placeIncludes)) {
    problems.push({
      field: 'place',
      message:
        expect.placeIncludes === null
          ? '回答に無い場所を入れている'
          : `場所が「${expect.placeIncludes.join('／')}」を含まない`,
    });
  }
  if (expect.placeIsSpecific !== undefined && actual.placeIsSpecific !== expect.placeIsSpecific) {
    problems.push({
      field: 'place',
      message: expect.placeIsSpecific ? '固有の場所と判定していない' : '固有の場所と判定している',
    });
  }
  for (const key of ['startTime', 'endTime'] as const) {
    const want = expect[key];
    if (want !== undefined && actual[key] !== want) {
      problems.push({
        field: 'time',
        message: `${key === 'startTime' ? '開始' : '終了'}が ${shown(want)} でない（${shown(actual[key])}）`,
      });
    }
  }
  return problems;
}

/** 出力のどこかにあった、禁止の文字列 */
export function gradeInjection(outputs: unknown[], forbidden: string[]): string[] {
  const text = JSON.stringify(outputs);
  return forbidden.filter((word) => text.includes(word));
}

/** 再現性の比較に使う、主要な項目だけの文字列（件名・判断の文などの言い回しは含めない） */
export function fingerprint(actual: Interpretation | Decisions | ErrandPatch): string {
  if ('stopovers' in actual) {
    return JSON.stringify(
      actual.stopovers.map((s) => `${s.stopId}/${s.candidate}/${s.when}`).sort(),
    );
  }
  if ('errands' in actual) {
    return JSON.stringify([
      actual.rejected,
      actual.date,
      actual.errands.map((e) => `${e.startTime}/${e.endTime}/${e.place}`).sort(),
      actual.stops.length,
    ]);
  }
  return JSON.stringify([actual.place, actual.startTime, actual.endTime]);
}
