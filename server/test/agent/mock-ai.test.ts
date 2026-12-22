import { describe, expect, it } from 'vitest';
import {
  encodePolyline,
  mockGoogleMaps,
  mockNavitime,
  mockVerifier,
} from '../../src/adapters/mock.js';
import type { PlanContext } from '../../src/agent/context.js';
import { createTravel } from '../../src/agent/lookup.js';
import { createMockAi } from '../../src/agent/mock-ai.js';
import { interpretCall } from '../../src/agent/prompts.js';
import {
  answerPlan,
  removeItem,
  revisePlan,
  startPlan,
  type Outcome,
  type PlannerDeps,
} from '../../src/agent/planner.js';

/** モックだけで計画を作る（通信なし）。店の営業時間は実際の時刻から作るので、時刻は差し替えない */
const maps = mockGoogleMaps();
const deps: PlannerDeps = {
  ai: createMockAi(),
  maps,
  travel: (options) => createTravel({ googleMaps: maps, navitime: mockNavitime() }, options),
  now: () => new Date(),
  remainingMs: () => 10_000,
};
const ctx: PlanContext = {
  user: {
    walkingSpeed: 'normal',
    preparationTimeMinutes: 30,
    priorityCondition: 'on_time',
    calendarUsageConsent: false,
    memoUsageConsent: false,
  } as PlanContext['user'],
  home: { lat: 35.6437, lng: 139.6703 },
  programs: [],
  memos: [],
  events: [],
  calendarFailed: false,
};
const saved = (outcome: Outcome, inputText = '') => ({
  draft: outcome.draft,
  clarificationCount: outcome.questions,
  inputText,
});
const items = (outcome: Outcome) => outcome.composed?.items ?? [];
const stopovers = (outcome: Outcome) => items(outcome).filter((i) => i.itemType === 'stopover');

describe('モックの AI・地図・乗換で計画を作る', () => {
  it('場所と時刻のある用事と買い物は、1回で完成する。電車の移動に経路・出口・乗車位置、徒歩に線がある', async () => {
    const outcome = await startPlan(
      deps,
      ctx,
      '明日、東京駅に13時に待ち合わせ。カレーの食材と排水口のネットを買いたい',
    );
    expect(outcome.status).toBe('completed');
    expect(outcome.purchaseItems?.map((p) => p.items)).toEqual([
      ['カレーの食材'],
      ['排水口のネット'],
    ]);
    const moves = items(outcome).filter((i) => i.itemType === 'move');
    const train = moves.find((m) => m.transportMode === 'train');
    expect(train).toMatchObject({ stationExit: '中央口', boardingPosition: '3号車付近' });
    expect(train?.route?.steps.map((s) => s.transportMode)).toEqual([
      'walk',
      'train',
      'train',
      'walk',
    ]);
    expect(moves.some((m) => m.transportMode === 'walk' && m.route?.polyline)).toBe(true);
    expect(stopovers(outcome)).toHaveLength(2);
  });

  it('開始の無い用事は質問し、回答の時刻で完成する。分からない回答が2回続けば、仮定で完成する', async () => {
    const first = await startPlan(deps, ctx, '明日、渋谷駅で打ち合わせ');
    expect(first).toMatchObject({ status: 'clarifying', draft: { pending: { kind: 'question' } } });
    const answered = await answerPlan(deps, ctx, saved(first), { answer: '15時' });
    expect(answered.status).toBe('completed');
    expect(answered.assumptions).toEqual([]);

    const second = await answerPlan(deps, ctx, saved(first), { answer: 'わからない' });
    expect(second).toMatchObject({ status: 'clarifying', questions: 2 });
    const third = await answerPlan(deps, ctx, saved(second), { answer: 'わからない' });
    expect(third.status).toBe('completed');
    expect(third.assumptions.length).toBeGreaterThan(0);
  });

  it('固有名でない場所は候補を2件出し、選ぶと完成する', async () => {
    const first = await startPlan(deps, ctx, '明日9時に歯医者');
    expect(first.draft.pending).toMatchObject({ kind: 'place' });
    expect(first.draft.pending?.options).toHaveLength(2);
    const outcome = await answerPlan(deps, ctx, saved(first), { selectedIds: ['p1'] });
    expect(outcome.status).toBe('completed');
  });

  it('用事が2件あれば予定の一覧を出し、選んだ内容で完成する', async () => {
    const first = await startPlan(
      deps,
      ctx,
      '明日10時に渋谷駅で打ち合わせ。明日15時に東京駅で待ち合わせ。スーパーで買い物',
    );
    expect(first.draft.pending).toMatchObject({ kind: 'selection' });
    const ids = [...first.draft.errands, ...first.draft.stops].map((x) => x.id);
    expect(ids).toHaveLength(3);
    const outcome = await answerPlan(deps, ctx, saved(first), { selectedIds: ids });
    expect(outcome.status).toBe('completed');
  });

  it('修正で買わない品目の立寄りが減り、項目の削除も通る', async () => {
    const first = await startPlan(
      deps,
      ctx,
      '明日、東京駅に13時に待ち合わせ。パン屋でパンを買いたい。カレーの食材も買う',
    );
    expect(stopovers(first)).toHaveLength(2);
    const revised = await revisePlan(deps, ctx, saved(first), {
      instruction: 'パンは買わなくていい',
      purchaseItems: first.purchaseItems,
    });
    expect(stopovers(revised)).toHaveLength(1);
    expect(revised.purchaseItems?.map((p) => p.items)).toEqual([['カレーの食材']]);

    const moved = await revisePlan(deps, ctx, saved(revised), {
      instruction: '14時に変更。ドラッグストアにも寄りたい',
      purchaseItems: revised.purchaseItems,
    });
    expect(moved.draft.errands[0]?.start).toContain('T14:00');
    expect(stopovers(moved)).toHaveLength(2);

    const removed = await removeItem(deps, ctx, saved(revised), stopovers(revised)[0]!.sourceId!);
    expect(removed.status).toBe('completed');
    expect(stopovers(removed)).toHaveLength(0);
  });

  it('「帰りに」「その前に」を、立寄りの前後の指定として読み、修正のあとも保つ', async () => {
    const after = await startPlan(deps, ctx, '明日、東京駅に13時に待ち合わせ。帰りに牛乳を買う');
    expect(after.draft.stops.map((s) => s.timing)).toEqual(['after']);
    const before = await startPlan(
      deps,
      ctx,
      '明日、東京駅に13時に待ち合わせ。その前にドラッグストアで洗剤を買う',
    );
    expect(before.draft.stops.map((s) => s.timing)).toEqual(['before']);
    const none = await startPlan(deps, ctx, '明日、東京駅に13時に待ち合わせ。牛乳を買いたい');
    expect(none.draft.stops[0]).not.toHaveProperty('timing');

    // 修正（品目を減らす）では、いまの計画の指定をそのまま返す
    const first = await startPlan(
      deps,
      ctx,
      '明日、東京駅に13時に待ち合わせ。帰りに牛乳と卵を買う',
    );
    const revised = await revisePlan(deps, ctx, saved(first), {
      instruction: '卵は買わなくていい',
      purchaseItems: first.purchaseItems,
    });
    expect(revised.draft.stops.map((s) => s.timing)).toEqual(['after']);
    // モックは「どの用事の前後か」を読まない（項目は null で返し、出力のスキーマを通る）
    for (const outcome of [after, before, none, first, revised]) {
      expect(outcome.draft.stops.some((s) => 'timingErrandId' in s)).toBe(false);
    }
  });

  it('「9時に家を出て…」は、家を出る時刻として読み、用事の開始にしない', async () => {
    const ai = createMockAi();
    const read = (text: string) =>
      ai.callTool(interpretCall({ now: '2026-11-25T08:00:00+09:00', text, events: [] }));
    const leaving = await read('明日、9時に家を出て病院に行く');
    expect(leaving).toMatchObject({
      departureTime: '09:00',
      errands: [{ title: '病院', place: '病院', startTime: null }],
    });
    expect((await read('8時半に自宅を出る。10時に新宿駅で待ち合わせ')).departureTime).toBe('08:30');
    const both = await read('8時半に自宅を出る。10時に新宿駅で待ち合わせ');
    expect(both.errands).toMatchObject([{ place: '新宿駅', startTime: '10:00' }]);
    // 家を出る時刻が無ければ null
    expect((await read('東京駅に13時に待ち合わせ')).departureTime).toBeNull();
  });

  it('外出と関係のない入力・対象外の日は 400 にする', async () => {
    await expect(startPlan(deps, ctx, 'こんにちは')).rejects.toMatchObject({ statusCode: 400 });
    await expect(startPlan(deps, ctx, '来週、東京駅に13時')).rejects.toMatchObject({
      statusCode: 400,
    });
  });
});

describe('モックの認証・ポリライン', () => {
  it('mock- で始まるトークンだけを通す（利用者の ID はトークンそのもの）', async () => {
    expect((await mockVerifier.verify('mock-a-example-com')).sub).toBe('mock-a-example-com');
    await expect(mockVerifier.verify('eyJhbGciOi.x.y')).rejects.toThrow();
  });

  it('符号化ポリラインは Google の公開例と同じ', () => {
    expect(
      encodePolyline([
        { lat: 38.5, lng: -120.2 },
        { lat: 40.7, lng: -120.95 },
        { lat: 43.252, lng: -126.453 },
      ]),
    ).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  });
});
