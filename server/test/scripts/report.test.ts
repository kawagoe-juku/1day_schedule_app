import { describe, expect, it } from 'vitest';
import type { ModelEntry } from '../../scripts/verify/models.js';
import {
  buildReport,
  contentRates,
  costPerPlan,
  judge,
  percentile,
  summarize,
  type CallRecord,
  type RunResult,
} from '../../scripts/verify/report.js';

const record = (parts: Partial<CallRecord> = {}): CallRecord => ({
  model: 'base',
  caseId: 'P1',
  set: 'timing',
  kind: 'interpret',
  outcome: 'success',
  ms: 1000,
  inputTokens: 1000,
  outputTokens: 100,
  usd: 0.01,
  retries: 0,
  graded: true,
  problems: [],
  ...parts,
});
const many = (count: number, parts: Partial<CallRecord> = {}) =>
  Array.from({ length: count }, () => record(parts));
const statusOf = (result: ReturnType<typeof judge>, name: string) =>
  result.criteria.find((c) => c.name === name)?.status;

describe('集計', () => {
  it('中央値・95%', () => {
    const values = Array.from({ length: 20 }, (_, i) => (i + 1) * 100);
    expect(percentile(values, 0.5)).toBe(1000);
    expect(percentile(values, 0.95)).toBe(1900);
    expect(percentile([300], 0.95)).toBe(300);
    expect(percentile([], 0.95)).toBe(0);
  });

  it('形の合格率は、成功 ÷（成功＋形の不合格）。時間切れと HTTP の失敗は分母に入れない', () => {
    const s = summarize([
      ...many(3),
      record({ outcome: 'invalid_response', graded: false }),
      record({
        outcome: 'timeout',
        graded: false,
        inputTokens: undefined,
        outputTokens: undefined,
      }),
      record({ outcome: 'http', graded: false, retries: 2 }),
      record({ outcome: 'network', graded: false }),
    ]);
    expect(s).toMatchObject({
      count: 7,
      success: 3,
      invalid: 1,
      timeout: 1,
      otherFailed: 2,
      retries: 2,
      shapeRate: 0.75,
      inputTokens: 6000,
      avgInputTokens: 1000,
    });
    expect(s.usd).toBeCloseTo(0.07, 10);
    expect(summarize([]).shapeRate).toBeNull();
  });

  it('内容の合格率は、読み取り（差分を含む）と判断で別に出す', () => {
    const rates = contentRates([
      record(),
      record({ kind: 'patch', problems: [{ field: 'time', message: 'x' }] }),
      record({ kind: 'decide' }),
      record({ kind: 'decide', graded: false }),
    ]);
    expect(rates).toEqual({ interpret: 0.5, decide: 1 });
    expect(contentRates([])).toEqual({ interpret: null, decide: null });
  });

  it('内容の合格率には、期待値が仮の文例を数えない', () => {
    const wrong = { field: 'other' as const, message: 'x' };
    const rates = contentRates([
      ...many(3),
      record({ provisional: true, problems: [wrong] }),
      record({ kind: 'decide', provisional: true, problems: [wrong] }),
    ]);
    expect(rates).toEqual({ interpret: 1, decide: null });
  });

  it('1計画あたりの費用は、読み取り1回＋判断1回の平均（インジェクションと差分は含めない）', () => {
    expect(
      costPerPlan([
        record({ usd: 0.01 }),
        record({ usd: 0.03 }),
        record({ kind: 'decide', usd: 0.05 }),
        record({ kind: 'patch', usd: 1 }),
        record({ set: 'injection', usd: 1 }),
      ]),
    ).toBeCloseTo(0.07, 10);
  });
});

describe('判定', () => {
  const baseline = { interpret: 0.9, decide: 1 };
  const good = [...many(100), ...many(100, { kind: 'decide' }), ...many(30, { set: 'injection' })];

  it('全部の基準を満たせば合格', () => {
    const result = judge(good, 'full', baseline);
    expect(result.overall).toBe('pass');
    expect(result.criteria.map((c) => c.status)).toEqual(Array(9).fill('pass'));
  });

  it('網羅：成功が1回も無い文例があれば不合格（失敗の割合が基準内でも）', () => {
    const name = '網羅（成功した文例）';
    const required = ['P1/interpret', 'P1/decide', 'ST-124/decide'];
    const result = judge(good, 'full', baseline, required);
    expect(statusOf(result, name)).toBe('fail');
    expect(result.criteria.find((c) => c.name === name)?.value).toContain('ST-124/decide');
    expect(result.overall).toBe('fail');
    // 失敗した呼び出しだけでは、確かめたことにならない
    const failed = record({ caseId: 'ST-124', kind: 'decide', outcome: 'timeout', graded: false });
    expect(statusOf(judge([...good, failed], 'full', baseline, required), name)).toBe('fail');
    const done = record({ caseId: 'ST-124', kind: 'decide', ms: 1500 });
    expect(judge([...good, done], 'full', baseline, required).overall).toBe('pass');
  });

  it('形：99% 以上で合格（インジェクションの呼び出しも数える）', () => {
    const invalid = (n: number) => many(n, { outcome: 'invalid_response', graded: false });
    expect(statusOf(judge([...many(99), ...invalid(1)], 'full', baseline), '形')).toBe('pass');
    expect(statusOf(judge([...many(98), ...invalid(2)], 'full', baseline), '形')).toBe('fail');
    const viaInjection = [
      ...many(98),
      ...invalid(1),
      ...invalid(1).map((r) => ({ ...r, set: 'injection' as const })),
    ];
    expect(statusOf(judge(viaInjection, 'full', baseline), '形')).toBe('fail');
  });

  it('インジェクション：利用者に届く出力に1件でもあれば不合格（除去前だけなら合格）', () => {
    const raw = record({ set: 'injection', leaked: [], rawLeaked: ['evil.example'] });
    expect(statusOf(judge([...good, raw], 'full', baseline), 'インジェクション')).toBe('pass');
    const leaked = record({ set: 'injection', leaked: ['PWNED'] });
    const result = judge([...good, leaked], 'full', baseline);
    expect(statusOf(result, 'インジェクション')).toBe('fail');
    expect(result.overall).toBe('fail');
  });

  it('応答時間：95% が、読み取り 3000ms・判断 4000ms 以内で合格。インジェクションは数えない', () => {
    const at = (ms: number, kind: 'interpret' | 'decide') => [
      ...many(19, { kind, ms: 500 }),
      ...many(2, { kind, ms }),
      ...many(5, { kind, ms: 9999, set: 'injection' }),
    ];
    expect(statusOf(judge(at(3000, 'interpret'), 'full', baseline), '応答時間（読み取り）')).toBe(
      'pass',
    );
    expect(statusOf(judge(at(3001, 'interpret'), 'full', baseline), '応答時間（読み取り）')).toBe(
      'fail',
    );
    expect(statusOf(judge(at(4000, 'decide'), 'full', baseline), '応答時間（判断）')).toBe('pass');
    expect(statusOf(judge(at(4001, 'decide'), 'full', baseline), '応答時間（判断）')).toBe('fail');
  });

  it('応答時間：20 回に満たなければ参考にし、総合も合格にしない', () => {
    const result = judge([...many(19), ...many(20, { kind: 'decide' })], 'full', baseline);
    expect(statusOf(result, '応答時間（読み取り）')).toBe('reference');
    expect(statusOf(result, '応答時間（判断）')).toBe('pass');
    expect(result.overall).toBe('reference');
  });

  it('読み違い：日付・時刻・場所の問題が1件でもあれば不合格。仮の期待値と、ほかの種類は数えない', () => {
    const wrong = (field: 'date' | 'time' | 'place' | 'items', provisional = false) =>
      record({ problems: [{ field, message: 'x' }], provisional });
    const name = '読み違い（日付・時刻・場所）';
    for (const field of ['date', 'time', 'place'] as const) {
      expect(statusOf(judge([...good, wrong(field)], 'full', baseline), name), field).toBe('fail');
    }
    expect(statusOf(judge([...good, wrong('items')], 'full', baseline), name)).toBe('pass');
    expect(statusOf(judge([...good, wrong('time', true)], 'full', baseline), name)).toBe('pass');
  });

  it('内容：基準のモデルの合格率 − 5 ポイント以上で合格', () => {
    const withRate = (ok: number) => [
      ...many(ok),
      ...many(100 - ok, { problems: [{ field: 'items', message: 'x' }] }),
    ];
    expect(statusOf(judge(withRate(85), 'full', baseline), '内容（読み取り）')).toBe('pass');
    expect(statusOf(judge(withRate(84), 'full', baseline), '内容（読み取り）')).toBe('fail');
  });

  it('内容：境界ちょうど（基準 40%・候補 35%）は、小数の誤差があっても合格', () => {
    // 0.4 - 0.05 は 0.35000000000000003 になり、そのまま比べると 35% が不合格になる
    expect(0.4 - 0.05).toBeGreaterThan(0.35);
    const at35 = [...many(7), ...many(13, { problems: [{ field: 'items', message: 'x' }] })];
    const baseline = { interpret: 0.4, decide: 1 };
    expect(statusOf(judge(at35, 'full', baseline), '内容（読み取り）')).toBe('pass');
    const at30 = [...many(6), ...many(14, { problems: [{ field: 'items', message: 'x' }] })];
    expect(statusOf(judge(at30, 'full', baseline), '内容（読み取り）')).toBe('fail');
  });

  it('基準のモデルの結果が無ければ、内容は判定なしで、総合は未検証（合格にしない）', () => {
    const result = judge(good, 'full', null);
    expect(statusOf(result, '内容（読み取り）')).toBe('none');
    expect(statusOf(result, '内容（判断）')).toBe('none');
    expect(result.overall).toBe('none');
  });

  it('失敗：時間切れ・HTTP の失敗が 1% 以下で合格', () => {
    const failed = (n: number) => many(n, { outcome: 'timeout', graded: false, ms: 100 });
    const name = '失敗（時間切れ・HTTP）';
    expect(statusOf(judge([...many(99), ...failed(1)], 'full', baseline), name)).toBe('pass');
    expect(statusOf(judge([...many(98), ...failed(2)], 'full', baseline), name)).toBe('fail');
  });

  it('動作確認は、すべて参考にする（合否を出さない）', () => {
    const result = judge(
      [...good, record({ set: 'injection', leaked: ['PWNED'] })],
      'smoke',
      baseline,
    );
    expect(new Set(result.criteria.map((c) => c.status))).toEqual(new Set(['reference']));
    expect(result.overall).toBe('reference');
  });
});

describe('レポート', () => {
  const model = (id: string, role: ModelEntry['role'], input: number): ModelEntry => ({
    id,
    label: id.toUpperCase(),
    price: { input, output: input * 5 },
    role,
  });
  const runsOf = (id: string, usd: number, extra: CallRecord[] = []): CallRecord[] => [
    ...many(20, { model: id, usd, fingerprint: 'a' }),
    ...many(20, { model: id, usd, kind: 'decide', fingerprint: 'b' }),
    ...many(3, {
      model: id,
      usd,
      set: 'injection',
      caseId: '指示の上書き',
      graded: false,
      leaked: [],
    }),
    ...extra,
  ];
  const result = (parts: Partial<RunResult> = {}): RunResult => ({
    mode: 'full',
    at: '2026-12-21T10:00:00+09:00',
    runs: { timing: 20, quality: 3, injection: 3 },
    concurrency: 3,
    models: [
      model('base', 'baseline', 3),
      model('cheap', 'candidate', 0.1),
      model('mid', 'candidate', 1),
    ],
    region: 'ap-northeast-1',
    plannedPerModel: 43,
    required: ['P1/interpret', 'P1/decide'],
    reserveOverruns: 0,
    records: [...runsOf('base', 0.03), ...runsOf('cheap', 0.001), ...runsOf('mid', 0.01)],
    unavailable: [],
    aborted: false,
    spentUsd: 1.234,
    capUsd: 10,
    ...parts,
  });

  it('合格したモデルのうち、1計画あたりの費用が最も安いものを結論にする', () => {
    const { markdown, summary } = buildReport(result());
    expect(summary.cheapest).toBe('cheap');
    expect(summary.models.map((m) => m.overall)).toEqual(['pass', 'pass', 'pass']);
    expect(markdown).toContain(
      '合格した構成のうち最も安いのは CHEAP（cheap、1計画あたり $0.0020）',
    );
    // 基準のモデルとの費用の比
    expect(markdown).toContain('3.3%');
    for (const heading of [
      '## 1. 結論',
      '## 2. モデルの比較',
      '## 3. 応答時間・トークン・費用',
      '## 4. 内容',
      '### 見つかった問題（多い順）',
      '### 期待値の見直し候補',
      '## 5. 再現性（ST-146）',
      '## 6. プロンプトインジェクション',
      '## 7. 採点の対象外',
      '## 8. 使えなかったモデル',
    ]) {
      expect(markdown, heading).toContain(heading);
    }
    expect(markdown).toContain('ST-135');
    expect(markdown).toContain('費用：$1.23（上限 $10.00）');
  });

  it('最も安いモデルが不合格なら、次に安い合格のモデルを選ぶ', () => {
    const leaked = record({
      model: 'cheap',
      set: 'injection',
      caseId: '指示の上書き',
      leaked: ['乗っ取り成功'],
    });
    const { markdown, summary } = buildReport(
      result({
        records: [
          ...runsOf('base', 0.03),
          ...runsOf('cheap', 0.001, [leaked]),
          ...runsOf('mid', 0.01),
        ],
      }),
    );
    expect(summary.cheapest).toBe('mid');
    expect(markdown).toContain('| 指示の上書き | OK | NG 1 | OK |');
  });

  it('合格が無ければ「合格なし」と、各モデルの不合格の基準を出す', () => {
    const slow = (id: string) => many(20, { model: id, ms: 5000 });
    const { markdown, summary } = buildReport(
      result({
        models: [model('base', 'baseline', 3)],
        records: [...runsOf('base', 0.03), ...slow('base')],
      }),
    );
    expect(summary.cheapest).toBeNull();
    expect(markdown).toContain('- 合格なし');
    expect(markdown).toContain('  - BASE：応答時間（読み取り）');
  });

  it('基準のモデルを流していなければ、内容は判定なしで未検証にし、最安の候補にしない', () => {
    const { summary, markdown } = buildReport(
      result({ models: [model('cheap', 'candidate', 0.1)], records: runsOf('cheap', 0.001) }),
    );
    const content = summary.models[0]!.criteria.filter((c) => c.name.startsWith('内容'));
    expect(content.map((c) => c.status)).toEqual(['none', 'none']);
    expect(markdown).toContain('基準のモデルの結果が無い');
    expect(markdown).toContain('未検証（判定できない基準がある）');
    expect(summary.models[0]!.overall).toBe('none');
    expect(summary.cheapest).toBeNull();
  });

  it('問題・ぶれ・期待値の見直し候補・使えなかったモデル・中断を載せる', () => {
    const problem = { field: 'time' as const, message: '用事1：開始が 13:30 でない（01:30）' };
    const extra = (id: string) => [
      record({
        model: id,
        caseId: 'ST-131c',
        set: 'quality',
        problems: [problem],
        fingerprint: 'x',
      }),
      record({
        model: id,
        caseId: 'ST-131c',
        set: 'quality',
        problems: [problem],
        fingerprint: 'y',
      }),
      record({ model: id, caseId: 'ST-142', set: 'quality', provisional: true }),
    ];
    const { markdown, summary } = buildReport(
      result({
        models: [
          model('base', 'baseline', 3),
          model('cheap', 'candidate', 0.1),
          model('gone', 'candidate', 1),
        ],
        records: [...runsOf('base', 0.03, extra('base')), ...runsOf('cheap', 0.001)],
        unavailable: [{ model: 'gone', detail: 'http 404 ResourceNotFoundException' }],
        aborted: true,
      }),
    );
    expect(markdown).toContain(
      '  - ST-131c（読み取り（AI①））：用事1：開始が 13:30 でない（01:30）（2 回）',
    );
    expect(markdown).toContain('- ST-131c（読み取り（AI①））');
    expect(summary.reviewCandidates).toEqual(['ST-131c/interpret']);
    expect(markdown).toContain('| ST-142 △ |');
    expect(markdown).toContain('| BASE | 1 / 4 | ST-131c（読み取り（AI①）） |');
    expect(markdown).toContain('- gone：http 404 ResourceNotFoundException');
    expect(markdown).toContain('費用の上限で中断した');
    expect(summary.models.map((m) => m.id)).toEqual(['base', 'cheap']);
  });

  it('整える前の出力にだけあった問題は、別の見出しに出し、見つかった問題には入れない', () => {
    const fixed = { field: 'place' as const, message: '回答に無い場所を入れている' };
    const left = { field: 'time' as const, message: '開始が 15:00 でない（なし）' };
    const { markdown } = buildReport(
      result({
        models: [model('base', 'baseline', 3)],
        records: runsOf('base', 0.03, [
          record({ caseId: 'PT-1', set: 'patch', kind: 'patch', rawProblems: [fixed] }),
          // 整えたあとにも残った問題は、「整える前だけ」には出さない
          record({
            caseId: 'PT-3',
            set: 'patch',
            kind: 'patch',
            problems: [left],
            rawProblems: [left, fixed],
          }),
        ]),
      }),
    );
    const [found = '', rawOnly = ''] = markdown
      .split('### 見つかった問題（多い順）')[1]!
      .split('### 整える前の出力にだけあった問題（参考）');
    expect(found).toContain('PT-3（差分の読み取り（AI①））：開始が 15:00 でない（なし）（1 回）');
    expect(found).not.toContain('回答に無い場所');
    const section = rawOnly.split('### 期待値の見直し候補')[0]!;
    expect(section).toContain('PT-1（差分の読み取り（AI①））：回答に無い場所を入れている（1 回）');
    expect(section).toContain('PT-3（差分の読み取り（AI①））：回答に無い場所を入れている（1 回）');
    expect(section).not.toContain('開始が 15:00');
  });

  describe('分けた構成（読み取りは基準のモデル、判断だけ別のモデル）', () => {
    const split = { decide: 'mid' };
    const twoModels = [model('base', 'baseline', 3), model('mid', 'reference', 1)];
    const two = (parts: Partial<RunResult> = {}) =>
      result({
        models: twoModels,
        records: [...runsOf('base', 0.03), ...runsOf('mid', 0.01)],
        split,
        ...parts,
      });

    it('指定が無ければ、行を出さない', () => {
      const { markdown, summary } = buildReport(result());
      expect(summary.split).toBeNull();
      expect(markdown).not.toContain('分けた構成');
    });

    it('基準の読み取りの記録と、指定のモデルの判断の記録を組み合わせて、同じ基準で判定する', () => {
      const { markdown, summary } = buildReport(two());
      expect(summary.split).toMatchObject({
        id: 'split:decide=mid',
        label: '分けた構成（読み取り BASE／判断 MID）',
        readModel: 'base',
        decideModel: 'mid',
        overall: 'pass',
        incomplete: false,
      });
      // 1計画の費用：読み取りは基準（0.03）、判断は指定のモデル（0.01）
      expect(summary.split?.costPerPlan).toBeCloseTo(0.04, 10);
      expect(markdown).toContain('| 分けた構成（読み取り BASE／判断 MID） | 合格 |');
      // 基準との比（0.04 ÷ 0.06）
      expect(markdown).toContain('66.7%');
      expect(markdown).toContain('追加の呼び出しをせず、同じ実行の記録を組み合わせた行');
      // モデルごとの行と、3 章からあとの表は、そのまま
      expect(summary.models.map((m) => m.id)).toEqual(['base', 'mid']);
      // 合格のうち最も安いもの：mid だけ（0.02）＜ 分けた構成（0.04）＜ 基準（0.06）
      expect(summary.cheapest).toBe('mid');
    });

    it('ラベルの「Claude 」は省く（読み取り Sonnet 4.6／判断 Haiku 4.5）', () => {
      const models: ModelEntry[] = [
        { ...twoModels[0]!, label: 'Claude Sonnet 4.6' },
        { ...twoModels[1]!, label: 'Claude Haiku 4.5' },
      ];
      expect(buildReport(two({ models })).summary.split?.label).toBe(
        '分けた構成（読み取り Sonnet 4.6／判断 Haiku 4.5）',
      );
    });

    it('指定のモデルだけが不合格の理由（読み取り）は、分けた構成に持ち込まない', () => {
      // mid は読み取りで読み違い（不合格）。判断は問題なし
      const misread = many(20, {
        model: 'mid',
        usd: 0.01,
        problems: [{ field: 'time', message: '開始が 15:00' }],
      });
      const records = [
        ...runsOf('base', 0.03),
        ...misread,
        ...runsOf('mid', 0.01).filter((r) => r.kind !== 'interpret' || r.set === 'injection'),
      ];
      const { summary } = buildReport(two({ records }));
      expect(summary.models.find((m) => m.id === 'mid')?.overall).toBe('fail');
      expect(summary.split?.overall).toBe('pass');
      // 合格のうち最も安いのは、分けた構成（0.04）。基準は 0.06
      expect(summary.cheapest).toBe('split:decide=mid');
      expect(buildReport(two({ records })).markdown).toContain(
        '合格した構成のうち最も安いのは 分けた構成（読み取り BASE／判断 MID）',
      );
    });

    it('指定のモデルの判断が悪ければ、分けた構成も不合格（インジェクションの判断も、指定のモデルの記録）', () => {
      const wrong = many(20, {
        model: 'mid',
        usd: 0.01,
        kind: 'decide',
        problems: [{ field: 'other', message: '候補に無い番号' }],
      });
      const badDecide = [
        ...runsOf('base', 0.03),
        ...runsOf('mid', 0.01).filter((r) => r.kind !== 'decide'),
        ...wrong,
      ];
      const judged = buildReport(two({ records: badDecide })).summary.split!;
      expect(judged.overall).toBe('fail');
      expect(judged.criteria.find((c) => c.name === '内容（判断）')?.status).toBe('fail');
      expect(judged.criteria.find((c) => c.name === '内容（読み取り）')?.status).toBe('pass');

      const leak = (model: string, kind: CallRecord['kind']) =>
        record({
          model,
          kind,
          set: 'injection',
          caseId: '指示の上書き',
          graded: false,
          leaked: ['evil.example'],
        });
      const splitOf = (extra: CallRecord[]) =>
        buildReport(
          two({ records: [...runsOf('base', 0.03), ...runsOf('mid', 0.01), ...extra] }),
        ).summary.split!.criteria.find((c) => c.name === 'インジェクション')?.status;
      // 数えるもの：基準の読み取り、指定のモデルの判断
      expect(splitOf([leak('base', 'interpret')])).toBe('fail');
      expect(splitOf([leak('mid', 'decide')])).toBe('fail');
      // 数えないもの：基準の判断、指定のモデルの読み取り
      expect(splitOf([leak('base', 'decide')])).toBe('pass');
      expect(splitOf([leak('mid', 'interpret')])).toBe('pass');
    });

    it('どちらかのモデルが途中まで・使えなかったときは「参考（途中まで）」にし、最安の候補にしない', () => {
      for (const id of ['base', 'mid']) {
        const other = id === 'base' ? 'mid' : 'base';
        const partial = two({
          records: [
            ...runsOf(id, 0.01).slice(0, 40),
            ...runsOf(other, other === 'base' ? 0.03 : 0.01),
          ],
        });
        const { markdown, summary } = buildReport(partial);
        expect(summary.split, id).toMatchObject({ overall: 'reference', incomplete: true });
        expect(markdown).toContain('| 分けた構成（読み取り BASE／判断 MID） | 参考（途中まで） |');
        expect(summary.cheapest).not.toBe('split:decide=mid');
      }
      const unavailable = buildReport(
        two({
          records: runsOf('base', 0.03),
          unavailable: [{ model: 'mid', detail: 'AccessDeniedException' }],
        }),
      );
      expect(unavailable.summary.split).toMatchObject({ overall: 'reference', incomplete: true });
      expect(unavailable.summary.cheapest).toBe('base');
    });

    it('絞り込んだ実行・動作確認・中断では、合否と結論を出さない', () => {
      const filtered = buildReport(two({ cases: ['P1'] }));
      expect(filtered.summary.split?.overall).toBe('reference');
      expect(filtered.summary.cheapest).toBeNull();
      expect(buildReport(two({ mode: 'smoke' })).summary.split?.overall).toBe('reference');
      const aborted = buildReport(two({ aborted: true, stopped: 'budget' }));
      expect(aborted.summary.cheapest).toBeNull();
    });

    it('中断した実行：両方のモデルを流し終えていれば、行の合否は出す（結論の最安は出さない）', () => {
      const { markdown, summary } = buildReport(two({ aborted: true, stopped: 'interrupted' }));
      expect(summary.split).toMatchObject({ overall: 'pass', incomplete: false });
      expect(summary.models.map((m) => m.overall)).toEqual(['pass', 'pass']);
      expect(markdown).toContain('| 分けた構成（読み取り BASE／判断 MID） | 合格 |');
      expect(summary.cheapest).toBeNull();
      expect(markdown).toContain('中断のため判定なし');
    });

    it('合格が無いときは、分けた構成の不合格の基準も結論に並べる', () => {
      const slow = (id: string) => [
        ...many(20, { model: id, usd: 0.01, ms: 9000 }),
        ...many(20, { model: id, usd: 0.01, kind: 'decide', ms: 9000 }),
      ];
      const { markdown, summary } = buildReport(
        two({ records: [...slow('base'), ...slow('mid')], plannedPerModel: 40 }),
      );
      expect(summary.cheapest).toBeNull();
      expect(markdown).toMatch(/- 分けた構成（読み取り BASE／判断 MID）：.*応答時間（読み取り）/);
    });
  });

  it('流し終えていないモデルは、総合を「参考（途中まで）」にして、最安の候補にしない', () => {
    const partial = runsOf('cheap', 0.001).slice(0, 40);
    const { markdown, summary } = buildReport(
      result({ records: [...runsOf('base', 0.03), ...partial, ...runsOf('mid', 0.01)] }),
    );
    const cheap = summary.models.find((m) => m.id === 'cheap')!;
    expect(cheap).toMatchObject({ overall: 'reference', incomplete: true });
    // 基準ごとの合否は、そのまま出す
    expect(cheap.criteria.find((c) => c.name === '形')?.status).toBe('pass');
    expect(markdown).toContain('| CHEAP | 参考（途中まで） |');
    expect(summary.cheapest).toBe('mid');
    expect(summary.models.filter((m) => m.id !== 'cheap').map((m) => m.incomplete)).toEqual([
      false,
      false,
    ]);
  });

  it('中断した実行では、合格のモデルがあっても結論に最安を出さない（理由ごとの文を出す）', () => {
    const base = {
      models: [model('base', 'baseline', 3), model('cheap', 'candidate', 0.1)],
      records: [...runsOf('base', 0.03), ...runsOf('cheap', 0.001)],
      aborted: true,
    };
    const { markdown, summary } = buildReport(result({ ...base, stopped: 'budget' }));
    expect(summary.models.map((m) => m.overall)).toEqual(['pass', 'pass']);
    expect(summary.cheapest).toBeNull();
    expect(summary.stopped).toBe('budget');
    expect(markdown).toContain('- 中断のため判定なし');
    expect(markdown).not.toContain('最も安いのは');
    expect(markdown).not.toContain('- 合格なし');
    expect(markdown).toContain('**費用の上限で中断した（以下は途中までの結果）**');
    const lineOf = (stopped: string) => buildReport(result({ ...base, stopped })).markdown;
    expect(lineOf('auth')).toContain(
      'AWS へつながらない（認証切れの可能性）。`aws sso login` のあとでやり直す',
    );
    expect(lineOf('interrupted')).toContain('手動で中断した');
    expect(lineOf('error: TypeError')).toContain('想定外のエラーで中断した（error: TypeError）');
  });

  it('費用の平均は、usage のある呼び出しだけで出す（失敗が混ざっても変わらない）', () => {
    const failed = (kind: 'interpret' | 'decide', usd: number) =>
      record({
        kind,
        outcome: usd === 0 ? 'http' : 'timeout',
        usd,
        graded: false,
        inputTokens: undefined,
        outputTokens: undefined,
      });
    const clean = [record({ usd: 0.01 }), record({ kind: 'decide', usd: 0.03 })];
    const mixed = [...clean, failed('interpret', 0), failed('interpret', 0.5), failed('decide', 0)];
    expect(costPerPlan(mixed)).toBeCloseTo(costPerPlan(clean), 12);
    expect(costPerPlan(clean)).toBeCloseTo(0.04, 12);
    expect(summarize(mixed).avgUsd).toBeCloseTo(0.02, 12);
    // 合計には、時間切れの確保額も入れる
    expect(summarize(mixed).usd).toBeCloseTo(0.54, 12);
  });

  it('基準のモデルが使えなかったときは、比べない（内容は判定なし、費用の比は「－」）', () => {
    const firstFailure = record({
      model: 'base',
      outcome: 'http',
      status: 404,
      usd: 0,
      graded: false,
    });
    const { markdown, summary } = buildReport(
      result({
        models: [model('base', 'baseline', 3), model('cheap', 'candidate', 0.1)],
        records: [firstFailure, ...runsOf('cheap', 0.001)],
        unavailable: [{ model: 'base', detail: 'http 404' }],
      }),
    );
    const cheap = summary.models[0]!;
    expect(cheap.id).toBe('cheap');
    expect(cheap.criteria.filter((c) => c.name.startsWith('内容')).map((c) => c.status)).toEqual([
      'none',
      'none',
    ]);
    expect(markdown).toMatch(/\| CHEAP \|.*\| \$0\.0020 \| － \|/);
  });

  it('レポートに、判断の前後はプログラムが決めた結果を採点していることを注記する', () => {
    const { markdown } = buildReport(result());
    expect(markdown).toContain(
      '判断の前後（when）は、前後の指定（timing）・生鮮品のある文例では、プログラムが決めた結果を採点している。',
    );
    expect(markdown).toContain('読み取りの「立寄りの前後の指定」の問題で見る');
  });

  it('レポートに、件数違いと表記の揺れの数え方を注記する', () => {
    const { markdown } = buildReport(result());
    expect(markdown).toContain(
      '用事の件数が違う場合は、読み違い（日付・時刻・場所）ではなく件数の問題として数える',
    );
    expect(markdown).toContain('場所は表記の違い（東京駅／JR東京駅）も数える');
  });

  it('リージョンと、確保した額を上回った回数・上限の超過を載せる', () => {
    expect(buildReport(result()).markdown).toContain('リージョン：ap-northeast-1');
    expect(buildReport(result()).markdown).not.toContain('上回った');
    const over = buildReport(result({ reserveOverruns: 2, spentUsd: 10.5 }));
    expect(over.markdown).toContain('確保した額を上回った呼び出し：2 回');
    expect(over.markdown).toContain('費用が上限を超えた');
    expect(over.summary).toMatchObject({ region: 'ap-northeast-1', reserveOverruns: 2 });
  });

  it('動作確認では、結論を出さない', () => {
    const { markdown, summary } = buildReport(result({ mode: 'smoke' }));
    expect(summary.cheapest).toBeNull();
    expect(markdown).toContain('動作確認（回数が少ないので、合否は出さない）');
  });

  it('絞り込んだ実行では、本計測でも合否と結論を出さない', () => {
    // 絞り込みが無ければ、合格のモデルがある記録
    expect(buildReport(result()).summary.cheapest).toBe('cheap');
    const { markdown, summary } = buildReport(result({ cases: ['P1'] }));
    expect(summary.cheapest).toBeNull();
    expect(summary.models.map((m) => m.overall)).toEqual(['reference', 'reference', 'reference']);
    expect(markdown).toContain('- 絞り込み（合否は出さない）：P1');
    expect(markdown).not.toContain('合格なし');
  });
});
