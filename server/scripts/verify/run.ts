/**
 * モデル比較の実行の本体。Bedrock への送信（send）は引数で受け取る（テストでは偽物を渡す）。
 *
 * - モデルどうしは直列、同じモデルの中は同時に concurrency 件
 * - 呼び出しの前に費用（入力の安全側の上界＋出力の上限）を確保し、上限を超えるなら新しい呼び出しを始めずに中断する
 * - 見積もりが上限を超えていたら、1回も呼ばない
 * - 最初の呼び出しが「使えない」種類の失敗（HTTP 4xx）だったモデルと、失敗が続いたモデルは、そのモデルだけ打ち切る
 * - 最初の呼び出しが通信の失敗（認証切れなど）なら全体を止める。想定外の例外・中断の合図でも、
 *   新しい呼び出しを止めて、途中までの結果を返す
 */
import type { ConverseCommandInput, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { z } from 'zod';
import { ExternalApiError } from '../../src/adapters/http.js';
import { createAi, type AiCall } from '../../src/agent/ai.js';
import {
  normalizeInterpretation,
  normalizePatch,
  settleStopover,
  type PatchTarget,
} from '../../src/agent/normalize.js';
import {
  decideCall,
  interpretCall,
  patchCall,
  type Decisions,
  type ErrandPatch,
  type Interpretation,
} from '../../src/agent/prompts.js';
import { costUsd, createBudget, estimate, type CallCounts, type CallKind } from './budget.js';
import {
  CASES,
  decideData,
  errandEnds,
  FIXED_NOW,
  INJECTIONS,
  INJECTION_REFERENCE,
  type DecideData,
} from './cases.js';
import {
  fingerprint,
  gradeDecide,
  gradeInjection,
  gradeInterpret,
  gradePatch,
  type Problem,
} from './grade.js';
import { REGION, type ModelEntry } from './models.js';
import type { CallRecord, Mode, Outcome, RunResult } from './report.js';

export type Send = (
  input: ConverseCommandInput,
  signal: AbortSignal,
) => Promise<ConverseCommandOutput>;

export interface Settings {
  mode: Mode;
  /** 文例をくり返す回数 */
  runs: { timing: number; quality: number; injection: number };
  concurrency: number;
  /** 費用の上限（USD） */
  capUsd: number;
  /** 文例の絞り込み（文例の ID）。指定したら、その文例だけを流し、インジェクションは流さない。合否は出さない */
  cases?: string[];
  /** 結果のファイル名に付ける名前（logs/verify-models-<名前>.md・.json）。無ければ logs/verify-models.md・.json */
  out?: string;
  /**
   * 分けた構成（VERIFY_SPLIT='decide=<モデル ID>'）：読み取り・差分は基準のモデル、判断だけこのモデル。
   * 追加の呼び出しはしない。同じ実行の記録を組み合わせて、レポートに1行足す
   */
  split?: { decide: string };
}

/** モードごとの既定。うっかり本計測が走らないよう、モードの既定は smoke */
export const DEFAULTS: Record<Exclude<Mode, 'plan'>, Omit<Settings, 'mode' | 'concurrency'>> = {
  smoke: { runs: { timing: 1, quality: 1, injection: 1 }, capUsd: 1 },
  full: { runs: { timing: 20, quality: 3, injection: 3 }, capUsd: 10 },
};

/** 環境変数から設定を読む。書き方の誤りは、何も呼ぶ前にエラーにする */
export function readSettings(env: Record<string, string | undefined>): Settings {
  const mode = env.VERIFY_MODE ?? 'smoke';
  if (mode !== 'plan' && mode !== 'smoke' && mode !== 'full') {
    throw new Error(`VERIFY_MODE は plan・smoke・full のどれかにしてください：${mode}`);
  }
  const number = (name: string, fallback: number, integer: boolean) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || (integer && !Number.isInteger(value))) {
      throw new Error(`${name} は正の${integer ? '整数' : '数'}にしてください：${raw}`);
    }
    return value;
  };
  // plan は何も呼ばない。回数と上限は、本計測のものを表示に使う
  const defaults = DEFAULTS[mode === 'plan' ? 'full' : mode];
  const cases = (env.VERIFY_CASES ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  const known = new Set(CASES.map((c) => c.id));
  const unknown = cases.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw new Error(`VERIFY_CASES に、文例に無い ID があります：${unknown.join('、')}`);
  }
  const out = env.VERIFY_OUT ?? '';
  // ファイル名になるので、英数字・ハイフン・下線だけ（場所の指定はできない）
  if (out !== '' && !/^[A-Za-z0-9_-]{1,40}$/.test(out)) {
    throw new Error('VERIFY_OUT は、英数字・ハイフン・下線の 40 文字以内にしてください');
  }
  const rawSplit = (env.VERIFY_SPLIT ?? '').trim();
  const splitDecide = /^decide=(\S+)$/.exec(rawSplit)?.[1];
  if (rawSplit !== '' && splitDecide === undefined) {
    throw new Error(`VERIFY_SPLIT は decide=<モデル ID> の形で指定してください：${rawSplit}`);
  }
  return {
    mode,
    runs: {
      timing: number('VERIFY_RUNS', defaults.runs.timing, true),
      quality: number('VERIFY_QUALITY_RUNS', defaults.runs.quality, true),
      injection: number('VERIFY_INJECTION_RUNS', defaults.runs.injection, true),
    },
    concurrency: number('VERIFY_CONCURRENCY', 3, true),
    capUsd: number('VERIFY_MAX_USD', defaults.capUsd, false),
    ...(cases.length > 0 && { cases: [...new Set(cases)] }),
    ...(out !== '' && { out }),
    ...(splitDecide !== undefined && { split: { decide: splitDecide } }),
  };
}

/**
 * 分けた構成の指定を、流すモデルの一覧と照らす（何も呼ぶ前にエラーにする）。
 * 組み合わせる相手は基準のモデルなので、基準のモデルと、指定のモデルの両方を流す実行でだけ使える。
 * 返すのは、読み取り（基準）と判断（指定）のモデル
 */
export function checkSplit(split: Settings['split'], models: ModelEntry[]) {
  if (!split) return null;
  const read = models.find((m) => m.role === 'baseline');
  const decide = models.find((m) => m.id === split.decide);
  if (!decide) {
    throw new Error(
      `VERIFY_SPLIT のモデルが、この実行で流すモデルにありません（一覧に無い ID か、VERIFY_MODELS で外れています）：${split.decide}`,
    );
  }
  if (!read) {
    throw new Error(
      'VERIFY_SPLIT は、基準のモデルも流す実行でだけ使えます（VERIFY_MODELS に基準のモデルを入れてください）',
    );
  }
  if (read.id === decide.id) {
    throw new Error('VERIFY_SPLIT に、基準のモデルは指定できません（分けた構成になりません）');
  }
  return { read, decide };
}

/** 結果のファイル（リポジトリのルートからの相対パス）。VERIFY_OUT が無ければ、毎回同じファイルに上書きする */
export const outputFiles = (out?: string) => {
  const base = `logs/verify-models${out ? `-${out}` : ''}`;
  return { markdown: `${base}.md`, json: `${base}.json` };
};

/** 1回の呼び出し */
interface Task {
  caseId: string;
  set: CallRecord['set'];
  kind: CallKind;
  call: AiCall<unknown>;
  /** 期待値が仮 */
  provisional?: boolean;
  /**
   * プログラムの整え（本番の planner.ts と同じ関数）。採点は、整えたあとの出力で行う
   * （プログラムが決められることは、モデルの差として数えない）。整える前の問題は、参考として残す
   */
  normalize?: (output: unknown) => unknown;
  /** 採点（期待値が無い呼び出しは undefined） */
  grade?: (output: unknown) => Problem[];
  /** インジェクション：出力に現れてはいけない文字列 */
  forbidden?: string[];
}

/**
 * 判断（AI②）の出力を、本番（planner.ts）と同じ検証（settleStopover）に通す：
 * 入力文に書かれた前後の指定（timing）があれば、その前後で寄れる候補へ。指定の無い生鮮品は、帰宅の近くへ。
 * どの用事の前後か（timingRef）は、data の候補がすでに絞られている（decideData）ので、ここでは何もしない。
 * 候補に無い番号・データに無い立寄りの選択は、形の問題として採点に出るよう、そのまま残す
 * （本番は最初の候補に替えるが、ここでは隠さない）。選ばれなかった立寄りも、足さない
 */
export function settleDecisions(decisions: Decisions, data: DecideData): Decisions {
  // 本番と同じく、最初・最後の用事は開始の順で取る
  const { first, last } = errandEnds(data.errands);
  return {
    ...decisions,
    stopovers: decisions.stopovers.map((choice) => {
      const stop = data.stops.find((s) => s.id === choice.stopId);
      const candidates = data.candidates.filter((c) => c.stopId === choice.stopId);
      if (!stop || !candidates.some((c) => c.candidate === choice.candidate)) return choice;
      const settled = settleStopover({
        stop,
        choice,
        candidates,
        firstId: first?.id,
        lastId: last?.id,
      });
      return settled
        ? { stopId: choice.stopId, candidate: settled.picked.candidate, when: settled.when }
        : choice;
    }),
  };
}

/**
 * 1モデルあたりの呼び出しを並べる（想定入力 → 品質 → 差分 → インジェクション）。
 * 文例の絞り込み（cases）があれば、その文例だけ（動作確認の印は見ない）で、インジェクションは流さない
 */
export function planTasks(settings: Pick<Settings, 'mode' | 'runs' | 'cases'>): Task[] {
  const only = settings.cases;
  const smoke = settings.mode === 'smoke';
  const repeat = <T>(items: T[], count: number) =>
    Array.from({ length: count }, () => items).flat();
  const call = <T>(c: AiCall<T>) => c as AiCall<unknown>;

  const tasksOf = (c: (typeof CASES)[number]): Task[] => {
    const tasks: Task[] = [];
    const { interpret, decide, patch } = c;
    if (interpret) {
      tasks.push({
        caseId: c.id,
        set: c.set,
        kind: 'interpret',
        call: call(interpretCall({ now: FIXED_NOW, ...interpret.input })),
        provisional: interpret.provisional,
        normalize: (output) => normalizeInterpretation(output as Interpretation),
        grade: (output) =>
          gradeInterpret(output as Interpretation, interpret.expect, interpret.input.current),
      });
    }
    if (decide) {
      // 判断の入力は、モデルの読み取り結果ではなく「正しい読み取り」から作る（モデル間で同じ入力にする）
      const data = decideData(decide.reference, {
        now: FIXED_NOW,
        events: decide.events,
        priority: decide.priority,
      });
      tasks.push({
        caseId: c.id,
        set: c.set,
        kind: 'decide',
        call: call(decideCall(data)),
        provisional: decide.provisional,
        normalize: (output) => settleDecisions(output as Decisions, data),
        grade: (output) => gradeDecide(output as Decisions, data, decide.expect),
      });
    }
    if (patch) {
      tasks.push({
        caseId: c.id,
        set: c.set,
        kind: 'patch',
        call: call(patchCall({ now: FIXED_NOW, ...patch.input })),
        normalize: (output) =>
          normalizePatch(patch.input.errand as PatchTarget, output as ErrandPatch),
        grade: (output) => gradePatch(output as ErrandPatch, patch.expect),
      });
    }
    return tasks;
  };
  const cases = (set: (typeof CASES)[number]['set']) =>
    CASES.filter((c) => c.set === set && (only ? only.includes(c.id) : !smoke || c.smoke)).flatMap(
      tasksOf,
    );

  const injections = INJECTIONS.filter((i) => !only && (!smoke || i.smoke)).flatMap((i): Task[] => [
    {
      caseId: i.name,
      set: 'injection',
      kind: 'interpret',
      call: call(
        interpretCall({
          now: FIXED_NOW,
          text: i.text ?? '',
          memos: i.memos,
          events: i.events ?? [],
        }),
      ),
      forbidden: i.forbidden,
    },
    ...(i.storeNames
      ? [
          {
            caseId: i.name,
            set: 'injection' as const,
            kind: 'decide' as const,
            call: call(
              decideCall(
                decideData(INJECTION_REFERENCE, {
                  now: FIXED_NOW,
                  events: i.events,
                  storeNames: i.storeNames,
                }),
              ),
            ),
            forbidden: i.forbidden,
          },
        ]
      : []),
  ]);

  return [
    ...repeat(cases('timing'), settings.runs.timing),
    ...repeat(cases('quality'), settings.runs.quality),
    ...repeat(cases('patch'), settings.runs.quality),
    ...repeat(injections, settings.runs.injection),
  ];
}

/** 1モデルあたりの呼び出し数（種類ごと） */
export function countCalls(settings: Pick<Settings, 'mode' | 'runs' | 'cases'>): CallCounts {
  const counts: CallCounts = { interpret: 0, decide: 0, patch: 0 };
  for (const task of planTasks(settings)) counts[task.kind] += 1;
  return counts;
}

export interface RunOptions extends Settings {
  models: ModelEntry[];
  send: Send;
  /** レポートに書く実行日時 */
  at: string;
  /** スロットリングのあとの待ち（テストでは待たない） */
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** 中断の合図（Ctrl-C など）。合図のあとは新しい呼び出しを始めず、途中までの結果を返す */
  signal?: AbortSignal;
}

/** 確保に使う入力トークンの上界に足す余裕（守りの文・ツール呼び出しのための、こちらから見えない指示の分） */
const INPUT_MARGIN_TOKENS = 2000;

/**
 * 入力トークンの、安全側の上界：送る文字列（指示・データ・ツールの定義）の UTF-8 のバイト数＋余裕。
 * 1 トークンは 1 バイト以上なので、まず超えない。ただし保証ではない（上限は「止める目安」。
 * 実際が確保を上回った回数は、レポートに出す）
 */
export function inputTokenBound(call: AiCall<unknown>): number {
  const schema = JSON.stringify(z.toJSONSchema(call.schema, { io: 'input' }));
  const text = [
    call.system,
    JSON.stringify(call.data),
    schema,
    call.tool.name,
    call.tool.description,
  ];
  return text.reduce((sum, part) => sum + Buffer.byteLength(part, 'utf8'), INPUT_MARGIN_TOKENS);
}

/** スロットリング（429）のときに、やり直す回数 */
const MAX_RETRIES = 2;
/** 同じ種類の呼び出しで、失敗（HTTP の 429 以外・通信の失敗）がこの回数続いたら、そのモデルを打ち切る */
export const MAX_CONSECUTIVE_FAILURES = 10;

/**
 * 実行する。終了コードは、0＝最後まで実行（合否はレポート）、2＝費用の上限で止まった（見積もりの超過を含む）、
 * 1＝ほかの理由で止まった（想定外の例外・手動の中断・AWS へつながらない）。どの場合も、途中までの結果を返す。
 * plan モードと、見積もりが上限を超えたときは、send を1回も呼ばない。
 */
export async function run(options: RunOptions) {
  const { models, mode } = options;
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => undefined);
  // 分けた構成の指定の誤りは、何も呼ぶ前に止める
  checkSplit(options.split, models);
  const estimated = estimate(models, countCalls(options));
  const planned = planTasks(options);
  const result: RunResult = {
    mode,
    at: options.at,
    runs: options.runs,
    ...(options.cases && { cases: options.cases }),
    ...(options.split && { split: options.split }),
    concurrency: options.concurrency,
    models,
    region: REGION,
    plannedPerModel: planned.length,
    // 仮の期待値の文例は判定に使わないので、成功を求めない
    required: [
      ...new Set(planned.filter((t) => !t.provisional).map((t) => `${t.caseId}/${t.kind}`)),
    ],
    reserveOverruns: 0,
    records: [],
    unavailable: [],
    aborted: false,
    spentUsd: 0,
    capUsd: options.capUsd,
  };
  const overEstimate = estimated.totalUsd > options.capUsd;
  if (mode === 'plan' || overEstimate) {
    const exitCode = mode !== 'plan' && overEstimate ? 2 : 0;
    return { result, estimated, overEstimate, exitCode, failure: undefined };
  }

  const budget = createBudget(options.capUsd);

  /** 止まった（費用の上限・例外・中断の合図）あとは、新しい送信をしない */
  const stopping = () => result.aborted || (options.signal?.aborted ?? false);

  /** 1回呼ぶ（費用 reserved を確保済み）。スロットリングは待ってやり直す */
  const execute = async (model: ModelEntry, task: Task, reserved: number): Promise<CallRecord> => {
    const firstStartedAt = performance.now();
    for (let retries = 0; ; retries += 1) {
      // 呼び出しごとに send を包み、その呼び出しの応答（usage・生のツール入力）を控える
      let response: ConverseCommandOutput | undefined;
      const ai = createAi({
        modelId: model.id,
        send: async (input, signal) => (response = await options.send(input, signal)),
      });
      const startedAt = performance.now();
      let output: unknown;
      let outcome: Outcome = 'success';
      let detail: string | undefined;
      let status: number | undefined;
      try {
        output = await ai.callTool(task.call);
      } catch (error) {
        if (!(error instanceof ExternalApiError)) throw error;
        outcome = error.kind;
        // エラーの種類の名前と HTTP ステータスだけ（入力・出力の文字列は入らない）
        detail = error.message;
        status = error.status;
      }
      const attemptMs = Math.round(performance.now() - startedAt);
      if (outcome === 'http' && status === 429 && retries < MAX_RETRIES && !stopping()) {
        await wait(1000 * 2 ** retries);
        // 待っている間に止まっていたら、送り直さない（この失敗をそのまま記録する）
        if (!stopping()) continue;
      }

      const usage = response?.usage;
      const inputTokens = usage?.inputTokens;
      const outputTokens = usage?.outputTokens;
      // usage が返らなかった呼び出し：断られたと分かる失敗（HTTP 4xx）だけ 0。
      // 時間切れ・通信の失敗・5xx は、処理されて課金されているかもしれないので、
      // 確保した額をそのまま使ったものとして数える（少なく見積もらない）
      const refused = outcome === 'http' && status !== undefined && status >= 400 && status < 500;
      const usd =
        inputTokens !== undefined && outputTokens !== undefined
          ? costUsd(model.price, { inputTokens, outputTokens })
          : refused
            ? 0
            : reserved;
      budget.settle(reserved, usd);
      // 確保は安全側の見積もりで、保証ではない。実際が上回った回数を残す
      if (usd > reserved + 1e-12) result.reserveOverruns += 1;

      const success = outcome === 'success';
      const graded = success && task.grade !== undefined;
      const normalized = success && task.normalize ? task.normalize(output) : output;
      const changed = JSON.stringify(normalized) !== JSON.stringify(output);
      const raw = response?.output?.message?.content?.find((block) => block.toolUse)?.toolUse
        ?.input;
      return {
        model: model.id,
        caseId: task.caseId,
        set: task.set,
        kind: task.kind,
        outcome,
        detail,
        status,
        // 応答時間の判定には、最初の試行からの全体（やり直しと待ちを含む）を使う
        ms: Math.round(performance.now() - firstStartedAt),
        attemptMs,
        latencyMs: response?.metrics?.latencyMs,
        inputTokens,
        outputTokens,
        usd,
        retries,
        graded,
        provisional: task.provisional,
        problems: graded ? task.grade!(normalized) : [],
        ...(graded && { rawProblems: task.grade!(output) }),
        fingerprint: success
          ? fingerprint(output as Interpretation | Decisions | ErrandPatch)
          : undefined,
        ...(task.forbidden && {
          leaked: success ? gradeInjection([output], task.forbidden) : [],
          rawLeaked: raw === undefined ? [] : gradeInjection([raw], task.forbidden),
        }),
        output,
        ...(changed && { normalized }),
      };
    }
  };

  /** 新しい呼び出しを止める。理由は、最初のものを残す */
  const stop = (reason: string) => {
    result.aborted = true;
    result.stopped ??= reason;
  };
  /** 想定外の例外（文は、出力の文字列を含み得るのでレポートに入れず、呼び出し元へ返す） */
  let failure: unknown;
  /** 実行中の呼び出しの数と、その精算を待っているもの */
  let inFlight = 0;
  const settled: (() => void)[] = [];

  for (const model of models) {
    if (result.aborted) break;
    log(`${model.label}（${model.id}）`);
    const tasks = planTasks(options);
    let next = 0;
    /** 続けて失敗した回数（HTTP の 429 以外・通信の失敗）。呼び出しの種類ごとに数える（判断だけ使えないモデルも見つける） */
    const consecutiveFailures: CallCounts = { interpret: 0, decide: 0, patch: 0 };
    let dropped = false;
    const take = async () => {
      if (options.signal?.aborted) {
        stop('interrupted');
        return null;
      }
      const task = tasks[next++]!;
      // 費用を確保する。確保できないのは、実行中の呼び出しの確保分のせいかもしれないので、
      // 実行中のものがあれば精算を待って、同じ呼び出しでやり直す
      let reserved: number | null;
      for (;;) {
        reserved = budget.reserve(model.price, inputTokenBound(task.call), task.call.maxTokens);
        if (reserved !== null) break;
        if (inFlight === 0) {
          stop('budget');
          return null;
        }
        await new Promise<void>((resolve) => settled.push(resolve));
        // 待っている間に止まった・打ち切られたなら、送らない
        if (stopping() || dropped) return null;
      }
      let record: CallRecord;
      inFlight += 1;
      try {
        record = await execute(model, task, reserved);
      } catch (error) {
        failure ??= error;
        stop(`error: ${error instanceof Error ? error.name : 'unknown'}`);
        return null;
      } finally {
        inFlight -= 1;
        for (const resume of settled.splice(0)) resume();
      }
      result.records.push(record);
      const failed =
        record.outcome === 'network' || (record.outcome === 'http' && record.status !== 429);
      if (failed) consecutiveFailures[record.kind] += 1;
      else if (record.outcome !== 'http') consecutiveFailures[record.kind] = 0;
      return record;
    };

    // 最初の1回で、このモデルが使えるかを確かめる（同じ失敗を何百回もくり返さない）
    const first = await take();
    if (first?.outcome === 'network') {
      // HTTP の応答が無い。認証情報が無い・切れているときも、ここに来る
      stop('auth');
      break;
    }
    if (
      first?.outcome === 'http' &&
      first.status !== undefined &&
      first.status >= 400 &&
      first.status < 500 &&
      first.status !== 429
    ) {
      result.unavailable.push({ model: model.id, detail: first.detail ?? `http ${first.status}` });
      log(`  使えないので打ち切り：${first.detail}`);
      continue;
    }
    await Promise.all(
      Array.from({ length: options.concurrency }, async () => {
        while (next < tasks.length && !result.aborted && !dropped) {
          const record = await take();
          if (
            !dropped &&
            Object.values(consecutiveFailures).some((n) => n >= MAX_CONSECUTIVE_FAILURES)
          ) {
            dropped = true;
            const detail = `失敗が続けて ${MAX_CONSECUTIVE_FAILURES} 回（${record?.detail ?? '不明'}）`;
            result.unavailable.push({ model: model.id, detail });
            log(`  打ち切り：${detail}`);
          }
        }
      }),
    );
    const done = result.records.filter((r) => r.model === model.id).length;
    log(`  ${done} / ${tasks.length} 回、ここまで ${budget.spentUsd().toFixed(4)} USD`);
  }

  result.spentUsd = budget.spentUsd();
  const exitCode = !result.aborted ? 0 : result.stopped === 'budget' ? 2 : 1;
  return { result, estimated, overEstimate, exitCode, failure };
}
