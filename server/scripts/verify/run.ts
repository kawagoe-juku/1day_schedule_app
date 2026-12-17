/**
 * モデル比較の実行の本体。Bedrock への送信（send）は引数で受け取る（テストでは偽物を渡す）。
 *
 * - モデルどうしは直列、同じモデルの中は同時に concurrency 件
 * - 呼び出しの前に費用を確保し、上限を超えるなら新しい呼び出しを始めずに中断する
 * - 見積もりが上限を超えていたら、1回も呼ばない
 * - 最初の呼び出しが「使えない」種類の失敗（HTTP 4xx）だったモデルは、そのモデルだけ打ち切る
 */
import type { ConverseCommandInput, ConverseCommandOutput } from '@aws-sdk/client-bedrock-runtime';
import { ExternalApiError } from '../../src/adapters/http.js';
import { createAi, type AiCall } from '../../src/agent/ai.js';
import {
  decideCall,
  interpretCall,
  patchCall,
  type Decisions,
  type ErrandPatch,
  type Interpretation,
} from '../../src/agent/prompts.js';
import {
  costUsd,
  createBudget,
  estimate,
  TOKEN_ESTIMATE,
  type CallCounts,
  type CallKind,
} from './budget.js';
import { CASES, decideData, FIXED_NOW, INJECTIONS, INJECTION_REFERENCE } from './cases.js';
import {
  fingerprint,
  gradeDecide,
  gradeInjection,
  gradeInterpret,
  gradePatch,
  type Problem,
} from './grade.js';
import type { ModelEntry } from './models.js';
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
  return {
    mode,
    runs: {
      timing: number('VERIFY_RUNS', defaults.runs.timing, true),
      quality: number('VERIFY_QUALITY_RUNS', defaults.runs.quality, true),
      injection: number('VERIFY_INJECTION_RUNS', defaults.runs.injection, true),
    },
    concurrency: number('VERIFY_CONCURRENCY', 3, true),
    capUsd: number('VERIFY_MAX_USD', defaults.capUsd, false),
  };
}

/** 1回の呼び出し */
interface Task {
  caseId: string;
  set: CallRecord['set'];
  kind: CallKind;
  call: AiCall<unknown>;
  /** 期待値が仮 */
  provisional?: boolean;
  /** 採点（期待値が無い呼び出しは undefined） */
  grade?: (output: unknown) => Problem[];
  /** インジェクション：出力に現れてはいけない文字列 */
  forbidden?: string[];
}

/** 1モデルあたりの呼び出しを並べる（想定入力 → 品質 → 差分 → インジェクション） */
export function planTasks(settings: Pick<Settings, 'mode' | 'runs'>): Task[] {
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
        grade: (output) => gradeInterpret(output as Interpretation, interpret.expect),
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
        grade: (output) => gradeDecide(output as Decisions, data, decide.expect),
      });
    }
    if (patch) {
      tasks.push({
        caseId: c.id,
        set: c.set,
        kind: 'patch',
        call: call(patchCall({ now: FIXED_NOW, ...patch.input })),
        grade: (output) => gradePatch(output as ErrandPatch, patch.expect),
      });
    }
    return tasks;
  };
  const cases = (set: (typeof CASES)[number]['set']) =>
    CASES.filter((c) => c.set === set && (!smoke || c.smoke)).flatMap(tasksOf);

  const injections = INJECTIONS.filter((i) => !smoke || i.smoke).flatMap((i): Task[] => [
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
export function countCalls(settings: Pick<Settings, 'mode' | 'runs'>): CallCounts {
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
}

/** スロットリング（429）のときに、やり直す回数 */
const MAX_RETRIES = 2;

/**
 * 実行する。終了コードは、0＝最後まで実行（合否はレポート）、2＝費用の上限で止まった（見積もりの超過を含む）。
 * plan モードと、見積もりが上限を超えたときは、send を1回も呼ばない。
 */
export async function run(options: RunOptions) {
  const { models, mode } = options;
  const wait = options.wait ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? (() => undefined);
  const estimated = estimate(models, countCalls(options));
  const result: RunResult = {
    mode,
    at: options.at,
    runs: options.runs,
    concurrency: options.concurrency,
    models,
    records: [],
    unavailable: [],
    aborted: false,
    spentUsd: 0,
    capUsd: options.capUsd,
  };
  const overEstimate = estimated.totalUsd > options.capUsd;
  if (mode === 'plan' || overEstimate) {
    return { result, estimated, overEstimate, exitCode: mode !== 'plan' && overEstimate ? 2 : 0 };
  }

  const budget = createBudget(options.capUsd);

  /** 1回呼ぶ。費用を確保できなければ null（呼ばない） */
  const execute = async (model: ModelEntry, task: Task): Promise<CallRecord | null> => {
    const reserved = budget.reserve(
      model.price,
      TOKEN_ESTIMATE[task.kind].inputTokens,
      task.call.maxTokens,
    );
    if (reserved === null) return null;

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
      const ms = Math.round(performance.now() - startedAt);
      if (outcome === 'http' && status === 429 && retries < MAX_RETRIES) {
        await wait(1000 * 2 ** retries);
        continue;
      }

      const usage = response?.usage;
      const inputTokens = usage?.inputTokens;
      const outputTokens = usage?.outputTokens;
      // usage が返らなかった呼び出しは、確保した額をそのまま使ったものとして数える（少なく見積もらない）
      const usd =
        inputTokens !== undefined && outputTokens !== undefined
          ? costUsd(model.price, { inputTokens, outputTokens })
          : reserved;
      budget.settle(reserved, usd);

      const success = outcome === 'success';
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
        ms,
        latencyMs: response?.metrics?.latencyMs,
        inputTokens,
        outputTokens,
        usd,
        retries,
        graded: success && task.grade !== undefined,
        provisional: task.provisional,
        problems: success && task.grade ? task.grade(output) : [],
        fingerprint: success
          ? fingerprint(output as Interpretation | Decisions | ErrandPatch)
          : undefined,
        ...(task.forbidden && {
          leaked: success ? gradeInjection([output], task.forbidden) : [],
          rawLeaked: raw === undefined ? [] : gradeInjection([raw], task.forbidden),
        }),
        output,
      };
    }
  };

  for (const model of models) {
    if (result.aborted) break;
    log(`${model.label}（${model.id}）`);
    const tasks = planTasks(options);
    let next = 0;
    const take = async () => {
      const record = await execute(model, tasks[next++]!);
      if (record === null) result.aborted = true;
      else result.records.push(record);
      return record;
    };

    // 最初の1回で、このモデルが使えるかを確かめる（同じ失敗を何百回もくり返さない）
    const first = await take();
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
        while (next < tasks.length && !result.aborted) await take();
      }),
    );
    const done = result.records.filter((r) => r.model === model.id).length;
    log(`  ${done} / ${tasks.length} 回、ここまで ${budget.spentUsd().toFixed(4)} USD`);
  }

  result.spentUsd = budget.spentUsd();
  return { result, estimated, overEstimate, exitCode: result.aborted ? 2 : 0 };
}
