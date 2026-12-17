import { describe, expect, it } from 'vitest';
import {
  isVaguePlace,
  normalizeInterpretation,
  normalizePatch,
} from '../../src/agent/normalize.js';
import { Interpretation } from '../../src/agent/prompts.js';
import { CASES } from '../../scripts/verify/cases.js';
import { gradeInterpret, gradePatch } from '../../scripts/verify/grade.js';
import { errand, intent } from '../helpers/agent-fakes.js';

const parsed = (errands: unknown[]) => Interpretation.parse(intent({ errands, stops: [] }));
const caseOf = (id: string) => CASES.find((c) => c.id === id)!;

describe('isVaguePlace（1か所に決まらない呼び方）', () => {
  it('位置の言葉＋の＋語、一般名詞だけの場所が当たる', () => {
    for (const place of [
      '駅前の内科',
      '近所のスーパー',
      '近くのカフェ',
      '最寄りの駅',
      'いつもの店',
      '歯医者',
      '内科',
      '会社',
      '駅',
      '保育園',
      ' 歯医者 ',
    ]) {
      expect(isVaguePlace(place), place).toBe(true);
    }
  });

  it('実名・駅名・住所・地名は当たらない', () => {
    for (const place of [
      '東京駅',
      '駅前歯科クリニック',
      '渋谷駅前のさくら歯科',
      'さくら歯科',
      '千代田区丸の内1-9-1',
      '東京ドーム',
      '池袋',
      '品川保育園',
      '近所',
    ]) {
      expect(isVaguePlace(place), place).toBe(false);
    }
  });
});

describe('normalizeInterpretation（読み取りの出力）', () => {
  it('1か所に決まらない呼び方の場所は、固有の場所の印を false にする', () => {
    const out = normalizeInterpretation(
      parsed([
        errand({ place: '駅前の内科', placeIsSpecific: true }),
        errand({ place: '歯医者', placeIsSpecific: true }),
      ]),
    );
    expect(out.errands.map((e) => e.placeIsSpecific)).toEqual([false, false]);
    // 場所の文字列・ほかの項目は変えない
    expect(out.errands.map((e) => e.place)).toEqual(['駅前の内科', '歯医者']);
    expect(out.errands[0]).toMatchObject({ title: '待ち合わせ', startTime: '13:00' });
  });

  it('実名・住所の印は、そのまま。false を true にはしない', () => {
    const input = parsed([
      errand({ place: '東京駅', placeIsSpecific: true }),
      errand({ place: '駅前歯科クリニック', placeIsSpecific: true }),
      errand({ place: '千代田区丸の内1-9-1', placeIsSpecific: true }),
      errand({ place: '東京駅', placeIsSpecific: false }),
      errand({ place: null, placeIsSpecific: false }),
    ]);
    expect(normalizeInterpretation(input)).toEqual(input);
  });

  it('場所が無いのに固有の印が付いていたら、false にする', () => {
    const out = normalizeInterpretation(parsed([errand({ place: null, placeIsSpecific: true })]));
    expect(out.errands[0]?.placeIsSpecific).toBe(false);
  });

  it('Haiku 4.5 の実際の出力（ST-124：「駅前の内科」を固有と判定）が、期待値で問題 0 件になる', () => {
    const raw = Interpretation.parse({
      rejected: false,
      date: 'today',
      mode: 'train',
      errands: [
        errand({
          title: '駅前の内科',
          place: '駅前の内科',
          placeIsSpecific: true,
          startTime: '10:00',
          endTime: null,
        }),
      ],
      stops: [
        {
          id: null,
          category: 'drugstore',
          chain: null,
          perishable: false,
          timing: 'after',
          items: ['薬'],
        },
      ],
      removedIds: [],
      shoppingTime: null,
      assumptions: [],
    });
    const { expect: want } = caseOf('ST-124').interpret!;
    expect(gradeInterpret(raw, want)).toEqual([
      { field: 'place', message: '用事1：固有の場所と判定している' },
    ]);
    expect(gradeInterpret(normalizeInterpretation(raw), want)).toEqual([]);
  });
});

describe('normalizePatch（差分の読み取りの出力）', () => {
  const current = { place: '新宿駅', startTime: '09:00', endTime: '10:00' };

  it('用事のいまの値と同じ場所・開始・終了は、null にする', () => {
    expect(
      normalizePatch(current, {
        place: '新宿駅',
        placeIsSpecific: true,
        startTime: '09:00',
        endTime: '10:00',
      }),
    ).toEqual({ place: null, placeIsSpecific: false, startTime: null, endTime: null });
  });

  it('違う値は残す（言い換えた場所も、そのまま）', () => {
    const patch = {
      place: 'JR新宿駅',
      placeIsSpecific: true,
      startTime: '15:00',
      endTime: '16:30',
    };
    expect(normalizePatch(current, patch)).toEqual(patch);
    // 用事に値が無い項目は、何も消さない
    expect(normalizePatch({ place: null, startTime: null, endTime: null }, patch)).toEqual(patch);
  });

  it('残った場所が、1か所に決まらない呼び方なら、固有の印を false にする', () => {
    expect(
      normalizePatch(current, {
        place: '駅前の内科',
        placeIsSpecific: true,
        startTime: null,
        endTime: null,
      }),
    ).toMatchObject({ place: '駅前の内科', placeIsSpecific: false });
  });

  it('Haiku 4.5 の実際の出力（PT-1・PT-2：用事の値を写した）が、期待値で問題 0 件になる', () => {
    const outputs = {
      'PT-1': { place: '新宿駅', placeIsSpecific: true, startTime: '15:00', endTime: null },
      'PT-2': {
        place: '渋谷駅前のさくら歯科',
        placeIsSpecific: true,
        startTime: '09:00',
        endTime: null,
      },
    };
    for (const [id, raw] of Object.entries(outputs)) {
      const { input, expect: want } = caseOf(id).patch!;
      expect(gradePatch(raw, want), id).toHaveLength(1);
      const settled = normalizePatch(input.errand as Parameters<typeof normalizePatch>[0], raw);
      expect(gradePatch(settled, want), id).toEqual([]);
    }
  });
});
