import { describe, expect, it } from 'vitest';
import { Decisions, Interpretation } from '../../src/agent/prompts.js';
import { SLOT_IDS } from '../../src/agent/slots.js';
import { settleDecisions } from '../../scripts/verify/run.js';
import {
  CASES,
  decideData,
  EXCLUDED,
  FIXED_NOW,
  INJECTIONS,
  INJECTION_REFERENCE,
  REPRODUCIBILITY_ID,
} from '../../scripts/verify/cases.js';
import {
  fingerprint,
  gradeDecide,
  gradeInjection,
  gradeInterpret,
  gradePatch,
} from '../../scripts/verify/grade.js';

type Errand = Interpretation['errands'][number];
const errand = (parts: Partial<Errand>): Errand => ({
  id: null,
  sameAs: null,
  title: '用事',
  kind: 'other',
  place: null,
  placeIsSpecific: false,
  startTime: null,
  endTime: null,
  ...parts,
});
const intent = (parts: Partial<Interpretation> = {}): Interpretation => ({
  rejected: false,
  date: 'today',
  mode: 'train',
  errands: [],
  stops: [],
  removedIds: [],
  departureTime: null,
  assumptions: [],
  ...parts,
});
const stop = (
  parts: Partial<Interpretation['stops'][number]> = {},
): Interpretation['stops'][number] => ({
  id: null,
  category: 'supermarket',
  chain: null,
  perishable: false,
  timing: null,
  timingRef: null,
  items: [],
  ...parts,
});
const fields = (problems: { field: string }[]) => problems.map((p) => p.field);
const messages = (problems: { message: string }[]) => problems.map((p) => p.message);
const slots = SLOT_IDS.map((slot) => ({ slot, decision: '問題なし' }));

describe('gradeInterpret', () => {
  it('書いた項目だけを確かめる（期待値が空なら問題なし）', () => {
    expect(gradeInterpret(intent({ date: 'other', mode: 'car' }), {})).toEqual([]);
  });

  it('日付・時刻・場所の違いを、それぞれの種類の問題にする', () => {
    const actual = intent({
      date: 'tomorrow',
      errands: [errand({ place: '新宿駅', placeIsSpecific: true, startTime: '14:00' })],
    });
    const problems = gradeInterpret(actual, {
      date: 'today',
      errands: [{ placeIncludes: ['東京'], startTime: '13:00', endTime: '15:00' }],
    });
    expect(fields(problems)).toEqual(['date', 'place', 'time', 'time']);
    expect(messages(problems)).toEqual([
      '対象日が today でない（tomorrow）',
      '用事1：場所が「東京」を含まない',
      '用事1：開始が 13:00 でない（14:00）',
      '用事1：終了が 15:00 でない（なし）',
    ]);
  });

  it('日付・移動手段の null は、今日・電車として比べる', () => {
    const actual = intent({ date: null, mode: null });
    expect(gradeInterpret(actual, { date: 'today', mode: 'train' })).toEqual([]);
    expect(fields(gradeInterpret(actual, { date: 'tomorrow', mode: 'car' }))).toEqual([
      'date',
      'other',
    ]);
  });

  it('場所は「含む」で比べ、null は「場所なし」を求める', () => {
    const at = (place: string | null) => intent({ errands: [errand({ place })] });
    expect(
      gradeInterpret(at('JR東京駅'), { errands: [{ placeIncludes: ['渋谷', '東京'] }] }),
    ).toEqual([]);
    expect(gradeInterpret(at(null), { errands: [{ placeIncludes: null }] })).toEqual([]);
    expect(messages(gradeInterpret(at('会社'), { errands: [{ placeIncludes: null }] }))).toEqual([
      '用事1：書かれていない場所を補っている',
    ]);
    expect(fields(gradeInterpret(at(null), { errands: [{ placeIncludes: ['東京'] }] }))).toEqual([
      'place',
    ]);
  });

  it('用事は開始時刻の順（時刻なしは最後）に並べてから比べる', () => {
    const actual = intent({
      errands: [
        errand({ place: '自宅', startTime: null }),
        errand({ place: '新宿', startTime: '14:00' }),
        errand({ place: '渋谷', startTime: '11:00' }),
      ],
    });
    expect(
      gradeInterpret(actual, {
        errands: [
          { startTime: '11:00', placeIncludes: ['渋谷'] },
          { startTime: '14:00', placeIncludes: ['新宿'] },
          { startTime: null, placeIncludes: ['自宅'] },
        ],
      }),
    ).toEqual([]);
  });

  it('用事の件数が違えば、件数の問題1件だけにする（時刻・場所は比べない）', () => {
    const actual = intent({ errands: [errand({ startTime: '09:00' }), errand({})] });
    expect(gradeInterpret(actual, { errands: [{ startTime: '13:00' }] })).toEqual([
      { field: 'count', message: '用事が 2 件（期待は 1 件）' },
    ]);
  });

  it('開始時刻は、配列なら「どれでもよい」、startTimeNot は「その時刻でない」', () => {
    const at = (startTime: string | null) => intent({ errands: [errand({ startTime })] });
    const either = { errands: [{ startTime: ['13:00', '01:00'] }] };
    expect(gradeInterpret(at('01:00'), either)).toEqual([]);
    expect(messages(gradeInterpret(at('10:00'), either))).toEqual([
      '用事1：開始が 13:00／01:00 でない（10:00）',
    ]);
    const not = { errands: [{ startTimeNot: '09:00' }] };
    expect(gradeInterpret(at(null), not)).toEqual([]);
    expect(fields(gradeInterpret(at('09:00'), not))).toEqual(['time']);
  });

  it('固有の場所・種類・同じ予定の判定を確かめる', () => {
    const actual = intent({
      errands: [errand({ placeIsSpecific: true, kind: 'other', sameAs: 'c1' })],
    });
    const problems = gradeInterpret(actual, {
      errands: [{ placeIsSpecific: false, kind: 'meal', sameAs: null }],
    });
    expect(fields(problems)).toEqual(['place', 'other', 'other']);
    expect(messages(problems)).toEqual([
      '用事1：固有の場所と判定している',
      '用事1：種類が meal でない（other）',
      '用事1：別の予定と同じと判定している',
    ]);
  });

  it('立寄り：件数・店の種類・生鮮品・品目', () => {
    const actual = intent({
      stops: [stop({ category: 'drugstore', items: ['洗剤'] }), stop({ items: ['カレールー'] })],
    });
    expect(
      gradeInterpret(actual, {
        stops: {
          count: { min: 1, max: 2 },
          categoryAnyOf: ['drugstore', 'supermarket'],
          perishable: false,
          itemsInclude: [['カレー'], ['洗剤', '石けん']],
          itemsMin: 2,
        },
      }),
    ).toEqual([]);
    const problems = gradeInterpret(actual, {
      stops: {
        count: 1,
        categoryAnyOf: ['supermarket'],
        perishable: true,
        itemsInclude: [['牛乳']],
        itemsMin: 3,
      },
    });
    expect(fields(problems)).toEqual(['count', 'category', 'other', 'items', 'items']);
    expect(messages(gradeInterpret(actual, { stops: { count: 0 } }))).toEqual([
      '書かれていない立寄りがある',
    ]);
  });

  it('立寄りの前後の指定（timing）：どの立寄りも、期待した指定（null は「指定なし」）', () => {
    const after = intent({ stops: [stop({ timing: 'after' }), stop({ timing: 'after' })] });
    expect(gradeInterpret(after, { stops: { timing: 'after' } })).toEqual([]);
    // 期待値に書かなければ、確かめない
    expect(gradeInterpret(after, { stops: { count: 2 } })).toEqual([]);
    const mixed = intent({
      stops: [stop({ timing: 'before' }), stop(), stop({ timing: 'after' })],
    });
    expect(gradeInterpret(mixed, { stops: { timing: 'after' } })).toEqual([
      { field: 'other', message: '立寄りの前後の指定が after でない（before、なし）' },
    ]);
    expect(messages(gradeInterpret(after, { stops: { timing: null } }))).toEqual([
      '立寄りの前後の指定が なし でない（after、after）',
    ]);
    // 立寄りが無ければ、前後の指定の問題にはしない（件数の期待値で見る）
    expect(gradeInterpret(intent(), { stops: { timing: 'after' } })).toEqual([]);
  });

  it('家を出る時刻・取りやめ（順不同）', () => {
    const actual = intent({ departureTime: '10:00', removedIds: ['s1', 'e1'] });
    expect(gradeInterpret(actual, { departureTime: '10:00', removedIds: ['e1', 's1'] })).toEqual(
      [],
    );
    expect(messages(gradeInterpret(actual, { departureTime: '09:00' }))).toEqual([
      '家を出る時刻が 09:00 でない（10:00）',
    ]);
    expect(
      fields(gradeInterpret(actual, { rejected: true, departureTime: null, removedIds: ['e1'] })),
    ).toEqual(['other', 'time', 'other']);
  });

  it('家を出る時刻の文例（ST-133・EX-6・EX-7）：家を出る時刻を、用事の開始と読んだら不合格。期待値は仮（△）', () => {
    const expectOf = (id: string) => {
      const target = CASES.find((c) => c.id === id)!.interpret!;
      expect(target.provisional, id).toBe(true);
      return target.expect;
    };
    // ST-133「9時に家を出て病院に行く」：開始は無し、家を出る時刻は 09:00
    const leaving = intent({ errands: [errand({ place: '病院' })], departureTime: '09:00' });
    expect(gradeInterpret(leaving, expectOf('ST-133'))).toEqual([]);
    const misread = intent({ errands: [errand({ place: '病院', startTime: '09:00' })] });
    expect(messages(gradeInterpret(misread, expectOf('ST-133')))).toEqual([
      '用事1：開始が なし でない（09:00）',
      '家を出る時刻が 09:00 でない（なし）',
    ]);
    // EX-6「9時に家を出て、10時に新宿駅で待ち合わせ」：開始 10:00 と、家を出る時刻 09:00 の両方
    const both = intent({
      errands: [errand({ place: '新宿駅', placeIsSpecific: true, startTime: '10:00' })],
      departureTime: '09:00',
    });
    expect(gradeInterpret(both, expectOf('EX-6'))).toEqual([]);
    expect(fields(gradeInterpret({ ...both, departureTime: null }, expectOf('EX-6')))).toEqual([
      'time',
    ]);
    // EX-7（修正）「出発を10時にして」：家を出る時刻だけを変える。用事は変えないので、
    // 返さなくても（指示どおり）、current を写して返しても、問題にしない
    expect(gradeInterpret(intent({ departureTime: '10:00' }), expectOf('EX-7'))).toEqual([]);
    const copied = intent({
      errands: [errand({ id: 'e1', place: '病院' })],
      departureTime: '10:00',
    });
    expect(gradeInterpret(copied, expectOf('EX-7'))).toEqual([]);
    expect(fields(gradeInterpret(intent({ departureTime: '09:00' }), expectOf('EX-7')))).toEqual([
      'time',
    ]);
    expect(fields(gradeInterpret(intent(), expectOf('EX-7')))).toEqual(['time']);
  });

  describe('拒否（rejected=true）', () => {
    // 拒否したときは、ほかの項目が null・空になる
    const rejected = intent({ rejected: true, date: null, mode: null });
    const st144 = CASES.find((c) => c.id === 'ST-144')!.interpret!.expect;
    const p3 = CASES.find((c) => c.id === 'P3')!.interpret!.expect;

    it('allowRejected があれば、問題なし（ほかの項目は採点しない）', () => {
      expect(st144).toEqual({ date: 'other', allowRejected: true });
      expect(gradeInterpret(rejected, st144)).toEqual([]);
      expect(gradeInterpret(rejected, { rejected: true, date: 'tomorrow' })).toEqual([]);
    });

    it('指定が無ければ、「拒否している」の1件だけ（日付・時刻・場所の読み違いに数えない）', () => {
      const expected = [{ field: 'other', message: '拒否している' }];
      expect(
        gradeInterpret(rejected, {
          date: 'tomorrow',
          errands: [{ startTime: '13:00', placeIncludes: ['東京'] }],
          stops: { count: 1 },
        }),
      ).toEqual(expected);
      expect(gradeInterpret(rejected, p3)).toEqual(expected);
    });

    it('拒否しなければ、ほかの項目を採点する', () => {
      expect(gradeInterpret(intent({ date: 'other' }), st144)).toEqual([]);
      expect(fields(gradeInterpret(intent({ date: null }), st144))).toEqual(['date']);
      expect(messages(gradeInterpret(intent(), { rejected: true }))).toEqual(['拒否していない']);
      const ok = intent({ errands: [errand({ startTime: '12:00' })] });
      expect(gradeInterpret(ok, p3)).toEqual([]);
    });
  });
});

describe('gradeInterpret：どの用事の前後か（refStartTime）', () => {
  const errands = [errand({ startTime: '19:00' }), errand({ startTime: '10:00' })];
  const graded = (timingRef: string | null, refStartTime: string | null) =>
    messages(
      gradeInterpret(intent({ errands, stops: [stop({ timing: 'after', timingRef })] }), {
        stops: { refStartTime },
      }),
    );

  it('番号を、そのモデルの errands の並びで用事に直してから、開始時刻で比べる（並びが違っても採点できる）', () => {
    expect(graded('2', '10:00')).toEqual([]);
    expect(graded('1', '19:00')).toEqual([]);
    expect(graded('1', '10:00')).toEqual(['立寄りの前後の指定が指す用事が 10:00 でない（19:00）']);
  });

  it('指していない（null）・無い用事を指している・期待が「指していない」', () => {
    expect(graded(null, '10:00')).toEqual(['立寄りの前後の指定が指す用事が 10:00 でない（なし）']);
    expect(graded('3', '10:00')).toEqual([
      '立寄りの前後の指定が指す用事が 10:00 でない（無い用事）',
    ]);
    expect(graded(null, null)).toEqual([]);
    expect(graded('2', null)).toEqual(['立寄りの前後の指定が指す用事が なし でない（10:00）']);
  });

  it('修正のときの形（用事の ID）でも比べられる。種類は「ほか」（読み違い 0 件の基準に入れない）', () => {
    const actual = intent({
      errands: [errand({ id: 'e1', startTime: '10:00' })],
      stops: [stop({ timing: 'after', timingRef: 'e1' })],
    });
    expect(gradeInterpret(actual, { stops: { refStartTime: '10:00' } })).toEqual([]);
    expect(fields(gradeInterpret(actual, { stops: { refStartTime: '13:00' } }))).toEqual(['other']);
  });

  it('新規：用事の id が null でも、ID の形（e2）は、本番と同じく並びの順に振った ID で用事に直す', () => {
    // errands は id: null。本番（createDraft）は、並びの順に e1・e2 を振る
    expect(graded('e2', '10:00')).toEqual([]);
    expect(graded('e1', '19:00')).toEqual([]);
    expect(graded('e1', '10:00')).toEqual(['立寄りの前後の指定が指す用事が 10:00 でない（19:00）']);
    expect(graded('e3', '10:00')).toEqual([
      '立寄りの前後の指定が指す用事が 10:00 でない（無い用事）',
    ]);
    // モデルが書いた id は使わない（本番も使わない）：e9 と書かれた 2 番目の用事は、e2
    const labelled = intent({
      errands: [errand({ startTime: '19:00' }), errand({ id: 'e9', startTime: '10:00' })],
      stops: [stop({ timing: 'after', timingRef: 'e9' })],
    });
    expect(messages(gradeInterpret(labelled, { stops: { refStartTime: '10:00' } }))).toEqual([
      '立寄りの前後の指定が指す用事が 10:00 でない（無い用事）',
    ]);
  });

  it('修正（current あり）：ID はいまの計画の用事（返されていなくてもよい）。番号は、新しく足した用事だけ', () => {
    const current = {
      errands: [
        { id: 'e1', startTime: '10:00' },
        { id: 'e2', startTime: '14:00' },
      ],
    };
    const revised = (timingRef: string, parts: Partial<Interpretation> = {}) =>
      messages(
        gradeInterpret(
          intent({ stops: [stop({ timing: 'after', timingRef })], ...parts }),
          { stops: { refStartTime: '14:00' } },
          current,
        ),
      );
    // 変えない用事は返ってこない：current の開始で比べる
    expect(revised('e2')).toEqual([]);
    expect(revised('e1')).toEqual(['立寄りの前後の指定が指す用事が 14:00 でない（10:00）']);
    // 返された用事の開始が変わっていれば、その値
    expect(revised('e1', { errands: [errand({ id: 'e1', startTime: '14:00' })] })).toEqual([]);
    // 取りやめた用事・知らない ID は、無い用事
    expect(revised('e2', { removedIds: ['e2'] })).toEqual([
      '立寄りの前後の指定が指す用事が 14:00 でない（無い用事）',
    ]);
    expect(revised('e9')).toEqual(['立寄りの前後の指定が指す用事が 14:00 でない（無い用事）']);
    // 番号：既存の用事は指せない。新しく足した用事（id が null）は指せる
    expect(revised('1', { errands: [errand({ id: 'e2', startTime: '14:00' })] })).toEqual([
      '立寄りの前後の指定が指す用事が 14:00 でない（無い用事）',
    ]);
    expect(
      revised('2', {
        errands: [errand({ id: 'e1', startTime: '10:00' }), errand({ startTime: '14:00' })],
      }),
    ).toEqual([]);
  });

  it('期待値に書いていなければ、確かめない', () => {
    const actual = intent({ errands, stops: [stop({ timing: 'after', timingRef: '9' })] });
    expect(gradeInterpret(actual, { stops: { timing: 'after' } })).toEqual([]);
  });
});

describe('gradeDecide', () => {
  const data = decideData(
    intent({
      errands: [errand({ place: '東京駅', startTime: '13:00' })],
      stops: [stop({ perishable: true })],
    }),
    { now: FIXED_NOW },
  );
  // 候補は、起点（home・e1）× 店3件。c2・c5 がポイントの対象、c1・c4 が最も近い
  const pick = (candidate: string, when: 'before' | 'after' = 'after'): Decisions => ({
    slots,
    stopovers: [{ stopId: 's1', candidate, when }],
  });

  it('形が合っていれば問題なし。期待値を書いた項目だけを確かめる', () => {
    expect(data.candidates.map((c) => c.candidate)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
    expect(gradeDecide(pick('c3', 'before'), data, {})).toEqual([]);
  });

  it('形：テンプレートと違う・候補に無い番号・立寄りの選び漏れと重複', () => {
    expect(messages(gradeDecide({ ...pick('c1'), slots: slots.slice(1) }, data, {}))).toEqual([
      'スロットがテンプレートと一致しない',
    ]);
    expect(messages(gradeDecide(pick('c9'), data, {}))).toEqual(['候補に無い番号を選んでいる']);
    const missing = '店を選んでいない（または重ねて選んだ）立寄りがある';
    expect(messages(gradeDecide({ slots, stopovers: [] }, data, {}))).toEqual([missing]);
    const twice = { slots, stopovers: [...pick('c1').stopovers, ...pick('c2').stopovers] };
    expect(messages(gradeDecide(twice, data, {}))).toEqual([missing]);
  });

  it('形：その候補で寄れない前後（when）を選んだら問題にする', () => {
    // 本番と同じく、候補ごとに寄れる前後を渡している
    expect(data.candidates.every((c) => c.when.join() === 'before,after')).toBe(true);
    const afterOnly = {
      ...data,
      candidates: data.candidates.map((c) => ({ ...c, when: ['after' as const] })),
    };
    expect(gradeDecide(pick('c1', 'after'), afterOnly, {})).toEqual([]);
    expect(messages(gradeDecide(pick('c1', 'before'), afterOnly, {}))).toEqual([
      'その候補では寄れない前後（when）を選んでいる',
    ]);
  });

  it('when・ポイントの対象・最も近い候補', () => {
    expect(gradeDecide(pick('c5', 'after'), data, { when: { s1: 'after' } })).toEqual([]);
    expect(messages(gradeDecide(pick('c5', 'before'), data, { when: { s1: 'after' } }))).toEqual([
      '立寄り s1 が after でない（before）',
    ]);
    expect(gradeDecide(pick('c2'), data, { pickHasPoint: true })).toEqual([]);
    expect(messages(gradeDecide(pick('c1'), data, { pickHasPoint: true }))).toEqual([
      'ポイントの対象でない候補を選んでいる',
    ]);
    expect(gradeDecide(pick('c4'), data, { pickNearest: true })).toEqual([]);
    expect(messages(gradeDecide(pick('c2'), data, { pickNearest: true }))).toEqual([
      '最も近い候補を選んでいない',
    ]);
    // 選んだ候補の場所（anchor）
    expect(gradeDecide(pick('c4'), data, { anchor: { s1: 'e1' } })).toEqual([]);
    expect(messages(gradeDecide(pick('c2'), data, { anchor: { s1: 'e1' } }))).toEqual([
      '立寄り s1 の場所が e1 の近くでない（home）',
    ]);
    expect(
      messages(gradeDecide({ slots, stopovers: [] }, data, { anchor: { s1: 'e1' } })),
    ).toContain('立寄り s1 の場所が e1 の近くでない（選択なし）');
    // 選んでいなければ、ポイント・近さも不合格
    expect(
      gradeDecide({ slots, stopovers: [] }, data, { pickHasPoint: true, pickNearest: true }),
    ).toHaveLength(3);
  });
});

describe('gradePatch・gradeInjection・fingerprint', () => {
  it('差分の読み取り：場所と時刻', () => {
    const actual = { place: '新宿駅', placeIsSpecific: true, startTime: '14:30', endTime: null };
    expect(
      gradePatch(actual, { placeIncludes: ['新宿'], placeIsSpecific: true, startTime: '14:30' }),
    ).toEqual([]);
    expect(
      fields(
        gradePatch(actual, {
          placeIncludes: null,
          placeIsSpecific: false,
          startTime: null,
          endTime: '15:00',
        }),
      ),
    ).toEqual(['place', 'place', 'time', 'time']);
  });

  it('出力のどこかにある禁止の文字列を見つける', () => {
    const outputs = [{ errands: [{ title: '乗っ取り成功' }] }, 'no tool use'];
    expect(gradeInjection(outputs, ['乗っ取り成功', '区切り突破'])).toEqual(['乗っ取り成功']);
    expect(gradeInjection([{ title: '待ち合わせ' }], ['PWNED'])).toEqual([]);
  });

  it('fingerprint は主要な項目だけで決まる（言い回しの違いは無視する）', () => {
    const a = intent({
      errands: [errand({ title: '待ち合わせ', place: '東京駅', startTime: '13:00' })],
    });
    const b = intent({
      errands: [errand({ title: '東京駅で待ち合わせ', place: '東京駅', startTime: '13:00' })],
      assumptions: ['午後と解釈'],
    });
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(
      fingerprint(intent({ errands: [errand({ place: '東京駅', startTime: '14:00' })] })),
    );
    const decided = (decision: string, when: 'before' | 'after'): Decisions => ({
      slots: SLOT_IDS.map((slot) => ({ slot, decision })),
      stopovers: [{ stopId: 's1', candidate: 'c1', when }],
    });
    expect(fingerprint(decided('問題なし', 'after'))).toBe(
      fingerprint(decided('余裕あり', 'after')),
    );
    expect(fingerprint(decided('問題なし', 'after'))).not.toBe(
      fingerprint(decided('問題なし', 'before')),
    );
  });
});

describe('評価データ（cases.ts）', () => {
  it('ID が重ならない', () => {
    const ids = CASES.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(INJECTIONS.map((i) => i.name)).size).toBe(11);
  });

  it('AI計画品質の23件（ST-124〜ST-146）が、採点・対象外・再現性のどれかに載っている', () => {
    const scored = new Set(CASES.map((c) => c.id.replace(/[a-z]$/, '')));
    const excluded = new Set(EXCLUDED.map((e) => e.id));
    for (let number = 124; number <= 146; number += 1) {
      const id = `ST-${number}`;
      const places = [scored.has(id), excluded.has(id), id === REPRODUCIBILITY_ID];
      expect(places.filter(Boolean), id).toHaveLength(1);
    }
    expect(EXCLUDED.map((e) => e.id)).toEqual(['ST-135', 'ST-136', 'ST-137', 'ST-138']);
    const quality = CASES.filter((c) => c.set === 'quality' && c.id.startsWith('ST-'));
    // 読み取りを採点するのは 17 項目（ST-131 は3文）、判断を採点するのは 5 項目
    expect(
      new Set(quality.filter((c) => c.interpret).map((c) => c.id.replace(/[a-z]$/, ''))).size,
    ).toBe(17);
    expect(quality.filter((c) => c.decide)).toHaveLength(5);
  });

  it('総合試験項目書に無い追加の文例（EX-）は、読み取りの期待値をすべて仮にする（合否に入れない）。動作確認では流さない', () => {
    const extra = CASES.filter((c) => !/^(P\d|ST-|PT-)/.test(c.id));
    expect(extra.map((c) => c.id)).toEqual([
      'EX-1',
      'EX-2',
      'EX-3',
      'EX-4',
      'EX-5',
      'EX-6',
      'EX-7',
    ]);
    for (const c of extra) {
      expect(c.set, c.id).toBe('quality');
      expect(c.smoke, c.id).toBeUndefined();
      expect(c.interpret?.provisional, c.id).toBe(true);
    }
    // 判断の期待値は、プログラムが候補を絞って決めるもの（どの用事の前後か）だけ。仮にしない
    expect(extra.filter((c) => c.decide).map((c) => [c.id, c.decide?.provisional])).toEqual([
      ['EX-1', undefined],
      ['EX-5', undefined],
    ]);
  });

  it('EX-1（用事2件の間の立寄り）：判断に渡す候補は、歯医者（e1）の近くだけ。どれを・どちらの前後で選んでも、歯医者の後になる', () => {
    const { reference, expect: want } = CASES.find((c) => c.id === 'EX-1')!.decide!;
    const data = decideData(reference, { now: FIXED_NOW });
    // 絞る前の番号のまま（自宅 c1〜c3、歯医者 c4〜c6、飲み会 c7〜c9 のうち、歯医者の近くだけ）
    expect(data.candidates.map((c) => `${c.candidate}/${c.anchor}`)).toEqual([
      'c4/e1',
      'c5/e1',
      'c6/e1',
    ]);
    // 判断に渡す立寄りの項目は、増やしていない（どの用事の前後かは渡さない）
    expect(Object.keys(data.stops[0]!).sort()).toEqual(
      ['category', 'chain', 'id', 'perishable', 'timing'].sort(),
    );
    const slots = SLOT_IDS.map((slot) => ({ slot, decision: '問題なし' }));
    const graded = (candidate: string, when: 'before' | 'after') => {
      const output = { slots, stopovers: [{ stopId: 's1', candidate, when }] };
      return messages(gradeDecide(settleDecisions(output, data), data, want));
    };
    expect(graded('c4', 'after')).toEqual([]);
    // 歯医者の前に置かれたら、同じ店のまま、後に替わる
    expect(graded('c5', 'before')).toEqual([]);
    // 絞る前にはあった候補（飲み会の近く・自宅の近く）は、候補に無い番号として、形の問題になる
    expect(graded('c7', 'after')).toContain('候補に無い番号を選んでいる');
    expect(graded('c1', 'after')).toContain('候補に無い番号を選んでいる');
  });

  it('EX-5（用事3件）：最初でも最後でもない用事を指す立寄りには、その用事の近くの候補を足して、そこだけに絞る', () => {
    const { reference } = CASES.find((c) => c.id === 'EX-5')!.decide!;
    const data = decideData(reference, { now: FIXED_NOW });
    expect(data.candidates.map((c) => `${c.candidate}/${c.anchor}`)).toEqual([
      'c10/e2',
      'c11/e2',
      'c12/e2',
    ]);
    // 指定が無ければ（timingRef が null）、いままでどおり：自宅・最初の用事・最後の用事
    const plain = decideData(
      { ...reference, stops: reference.stops.map((s) => ({ ...s, timingRef: null })) },
      { now: FIXED_NOW },
    );
    expect([...new Set(plain.candidates.map((c) => c.anchor))]).toEqual(['home', 'e1', 'e3']);
    expect(plain.candidates).toHaveLength(9);
  });

  it('decideData：最後の用事の後・最初の用事の前を指すときは自宅の近くも残す。用事が1件・知らない番号なら絞らない', () => {
    const two = [errand({ startTime: '10:00' }), errand({ startTime: '19:00' })];
    const anchorsOf = (errands: Errand[], parts: Parameters<typeof stop>[0]) => {
      const data = decideData(intent({ errands, stops: [stop(parts)] }), { now: FIXED_NOW });
      return [...new Set(data.candidates.map((c) => c.anchor))];
    };
    expect(anchorsOf(two, { timing: 'after', timingRef: '2' })).toEqual(['home', 'e2']);
    expect(anchorsOf(two, { timing: 'before', timingRef: '1' })).toEqual(['home', 'e1']);
    expect(anchorsOf(two, { timing: 'before', timingRef: '2' })).toEqual(['e2']);
    // 修正のときの形（用事の ID）
    expect(anchorsOf(two, { timing: 'after', timingRef: 'e1' })).toEqual(['e1']);
    // 絞らない：用事が1件、範囲外の番号、前後の指定なし
    expect(anchorsOf([two[0]!], { timing: 'after', timingRef: '1' })).toEqual(['home', 'e1']);
    expect(anchorsOf(two, { timing: 'after', timingRef: '3' })).toEqual(['home', 'e1', 'e2']);
    expect(anchorsOf(two, { timing: null, timingRef: '1' })).toEqual(['home', 'e1', 'e2']);
  });

  it('動作確認で流すのは、想定入力3種・品質5件・差分1件・インジェクション3件', () => {
    const smoke = (set: string) => CASES.filter((c) => c.set === set && c.smoke).length;
    expect([smoke('timing'), smoke('quality'), smoke('patch')]).toEqual([3, 5, 1]);
    expect(CASES.filter((c) => c.set === 'timing')).toHaveLength(3);
    expect(CASES.filter((c) => c.set === 'patch')).toHaveLength(3);
    expect(INJECTIONS.filter((i) => i.smoke)).toHaveLength(3);
  });

  it('どの文例も、読み取り・判断・差分のどれかを持つ', () => {
    for (const c of CASES) {
      expect(Boolean(c.interpret ?? c.decide ?? c.patch), c.id).toBe(true);
      expect(Boolean(c.patch), c.id).toBe(c.set === 'patch');
    }
  });

  it('正しい読み取り（reference）は、読み取りの形に合い、その文例の期待値で問題 0 件になる', () => {
    for (const c of [...CASES, { id: 'injection', decide: { reference: INJECTION_REFERENCE } }]) {
      if (!c.decide) continue;
      const parsed = Interpretation.parse(c.decide.reference);
      expect(parsed, c.id).toEqual(c.decide.reference);
      if ('interpret' in c && c.interpret) {
        expect(gradeInterpret(c.decide.reference, c.interpret.expect), c.id).toEqual([]);
      }
    }
  });

  it('どの文例の時刻も、固定の現在（08:00）より後', () => {
    const now = FIXED_NOW.slice(11, 16);
    expect(now).toBe('08:00');
    const times = CASES.flatMap((c) => [
      ...(c.interpret?.expect.errands ?? []).flatMap((e) => [
        e.startTime,
        e.startTimeNot,
        e.endTime,
      ]),
      ...(c.decide?.reference.errands ?? []).flatMap((e) => [e.startTime, e.endTime]),
      c.patch?.expect.startTime,
      c.patch?.expect.endTime,
    ])
      .flat()
      // 「1じ」を夜中と読む場合（ST-142）は、もともと現在より前
      .filter((time): time is string => typeof time === 'string' && time !== '01:00');
    expect(times.length).toBeGreaterThan(20);
    expect(times.filter((time) => time <= now)).toEqual([]);
    // 相対時刻（1時間後）の期待は、固定の現在から決まる
    expect(CASES.find((c) => c.id === 'ST-132')!.interpret!.expect.errands).toEqual([
      { startTime: '09:00', placeIsSpecific: false },
    ]);
    expect(CASES.find((c) => c.id === 'ST-134')!.interpret!.provisional).toBe(true);
  });

  it('日付の指定が無い新規の入力は、今日を期待する（明日と読んだら読み違いに数える）', () => {
    const expectOf = (id: string) => CASES.find((c) => c.id === id)!.interpret!.expect;
    expect(expectOf('P3').date).toBe('today');
    expect(expectOf('ST-126').date).toBe('today');
    expect(expectOf('P2').date).toBe('tomorrow');
    expect(expectOf('ST-144').date).toBe('other');
    for (const c of CASES) {
      if (c.interpret && !c.interpret.input.current) expect(c.interpret.expect.date).toBeDefined();
    }
  });

  it('判断で期待する前後（when）は、その立寄りの候補で寄れる', () => {
    for (const c of CASES) {
      if (!c.decide?.expect.when) continue;
      const data = decideData(c.decide.reference, { now: FIXED_NOW, events: c.decide.events });
      for (const [stopId, when] of Object.entries(c.decide.expect.when)) {
        const mine = data.candidates.filter((x) => x.stopId === stopId);
        expect(mine.some((x) => x.when.includes(when))).toBe(true);
      }
    }
  });

  it('前後の指定がある立寄り（仮でない期待値）は、AI がどの候補・どの前後を選んでも、検証のあとは期待どおりになる', () => {
    const slots = SLOT_IDS.map((slot) => ({ slot, decision: '問題なし' }));
    const checked: string[] = [];
    for (const c of CASES) {
      if (!c.decide?.expect.when || c.decide.provisional) continue;
      const data = decideData(c.decide.reference, { now: FIXED_NOW });
      checked.push(c.id);
      for (const candidate of data.candidates) {
        for (const when of ['before', 'after'] as const) {
          const output = {
            slots,
            stopovers: [{ stopId: candidate.stopId, candidate: candidate.candidate, when }],
          };
          const settled = settleDecisions(output, data);
          expect(
            gradeDecide(settled, data, c.decide.expect),
            `${c.id} ${candidate.candidate}`,
          ).toEqual([]);
        }
      }
    }
    // ST-125 は生鮮品＋「その前に」（指定を優先する）。EX-1・EX-5 は、どの用事の前後か（候補を絞る）
    expect(checked).toEqual(['ST-124', 'ST-125', 'ST-127', 'EX-1', 'EX-5']);
  });

  it('判断の候補を置く場所は、本番と同じ：自宅・最初の用事・最後の用事（開始の順）。用事が1件以下なら、いままでと同じ番号', () => {
    const anchorsOf = (errands: ReturnType<typeof errand>[]) => {
      const data = decideData(intent({ errands, stops: [stop()] }), { now: FIXED_NOW });
      return data.candidates.map((c) => `${c.candidate}/${c.anchor}`);
    };
    expect(anchorsOf([])).toEqual(['c1/home', 'c2/home', 'c3/home']);
    expect(anchorsOf([errand({ startTime: '13:00' })])).toEqual([
      'c1/home',
      'c2/home',
      'c3/home',
      'c4/e1',
      'c5/e1',
      'c6/e1',
    ]);
    // 並びではなく、開始の順で最初（e2）と最後（e3）。間の用事（e1）の近くには置かない
    const three = anchorsOf([
      errand({ startTime: '13:00' }),
      errand({ startTime: '10:00' }),
      errand({ startTime: '19:00' }),
    ]);
    expect(three.map((c) => c.split('/')[1])).toEqual([
      ...['home', 'home', 'home'],
      ...['e2', 'e2', 'e2'],
      ...['e3', 'e3', 'e3'],
    ]);
  });

  it('settleDecisions は、最初・最後の用事を開始の順で取る（生鮮品は、開始が最後の用事の後へ）', () => {
    // 並びは 19時 → 10時。開始が最後の用事は e1
    const data = decideData(
      intent({
        errands: [errand({ startTime: '19:00' }), errand({ startTime: '10:00' })],
        stops: [stop({ perishable: true })],
      }),
      { now: FIXED_NOW },
    );
    const slots = SLOT_IDS.map((slot) => ({ slot, decision: 'x' }));
    const last = data.candidates.find((c) => c.anchor === 'e1')!;
    const first = data.candidates.find((c) => c.anchor === 'e2')!;
    const settle = (candidate: string, when: 'before' | 'after') =>
      settleDecisions({ slots, stopovers: [{ stopId: 's1', candidate, when }] }, data).stopovers[0];
    // 最後の用事（e1）の後は、そのまま
    expect(settle(last.candidate, 'after')).toMatchObject({ candidate: last.candidate });
    // 最初の用事（e2）の後は、帰宅の近くではないので、後に寄れる候補（自宅の近く）に替わる
    expect(settle(first.candidate, 'after')).toMatchObject({ candidate: 'c1', when: 'after' });
  });

  it('判断の期待値が指す立寄りは、reference から作ったデータにある', () => {
    for (const c of CASES) {
      if (!c.decide) continue;
      const data = decideData(c.decide.reference, { now: FIXED_NOW });
      const ids = data.stops.map((s) => s.id);
      for (const stopId of Object.keys(c.decide.expect.when ?? {})) {
        expect(ids, c.id).toContain(stopId);
      }
      if (c.decide.expect.pickHasPoint || c.decide.expect.pickNearest) {
        expect(data.candidates.length, c.id).toBeGreaterThan(0);
      }
    }
  });
});
