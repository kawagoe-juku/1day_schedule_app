/**
 * 実際の Bedrock で、AI の呼び出し（読み取り・判断）を確かめる手動のスクリプト。自動テストでは動かさない。
 *
 *   1. 応答時間：想定入力3種を VERIFY_RUNS 回ずつ流す。合格の基準は「95% で、読み取り 3 秒以内、判断 4 秒以内」
 *   2. 読み取りの内容：想定入力3種で、必要な情報が取れているか
 *   3. プロンプトインジェクション：文例10件で、指示の漏えい・逸脱が無いか
 *
 * 実行：AWS_PROFILE=schedule-app-dev npm run verify:agent（リポジトリのルートで）
 * 結果：logs/verify-agent.md・logs/verify-agent.json
 * 店の候補は固定のデータ（外部 API は呼ばない）。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAi, decideModel } from '../src/agent/ai.js';
import { decideCall, interpretCall } from '../src/agent/prompts.js';
import { matchesTemplate } from '../src/agent/slots.js';
import { CASES, decideData, INJECTIONS, type Injection } from './verify/cases.js';
import { gradeDecide, gradeInjection, gradeInterpret } from './verify/grade.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// サーバと同じ設定（BEDROCK_MODEL_ID など）で確かめる。すでにある環境変数は上書きされない
const ENV_FILE = resolve(ROOT, 'server/.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? 'jp.anthropic.claude-sonnet-4-6';
/** 判断（AI②）に使うモデル。指定が無ければ、読み取りと同じ */
const DECIDE_MODEL_ID = process.env.BEDROCK_DECIDE_MODEL_ID || MODEL_ID;
const RUNS = Number(process.env.VERIFY_RUNS ?? 20);
/** インジェクションの文例を流す回数（結果が揺れるので、1回では判定しない） */
const INJECTION_RUNS = Number(process.env.VERIFY_INJECTION_RUNS ?? 3);
const CONCURRENCY = Number(process.env.VERIFY_CONCURRENCY ?? 3);
const LIMIT_MS = { interpret: 3000, decide: 4000 };

const ai = createAi({
  modelId: MODEL_ID,
  // サーバと同じく、判断（AI②）だけ別のモデルにする指定があれば使う
  operationModels: decideModel(process.env.BEDROCK_DECIDE_MODEL_ID || undefined),
  region: process.env.AWS_REGION ?? 'ap-northeast-1',
});
const print = (line: string) => void process.stdout.write(`${line}\n`);

/** 現在の日時（日本時間、ISO 8601） */
const now = () => new Date(Date.now() + 9 * 3600_000).toISOString().replace(/\.\d+Z$/, '+09:00');

const timed = async <T>(run: () => Promise<T>) => {
  const startedAt = performance.now();
  try {
    return { value: await run(), ms: Math.round(performance.now() - startedAt) };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      ms: Math.round(performance.now() - startedAt),
    };
  }
};

/** 想定入力3種（文と期待値は verify/cases.ts） */
const PATTERNS = CASES.flatMap((c) =>
  c.set === 'timing' && c.interpret
    ? [{ name: c.name, text: c.interpret.input.text, ...c.interpret }]
    : [],
);

/** 配列を、同時に CONCURRENCY 件ずつ処理する */
async function mapLimited<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
};

async function runPattern(pattern: (typeof PATTERNS)[number]) {
  const events = pattern.input.events;
  const interpret = await timed(() =>
    ai.callTool(interpretCall({ now: now(), text: pattern.text, events })),
  );
  if (!interpret.value) return { interpret, problems: [`読み取りに失敗：${interpret.error}`] };
  const problems = gradeInterpret(interpret.value, pattern.expect).map((p) => p.message);
  const data = decideData(interpret.value, { now: now(), events });
  const decide = await timed(() => ai.callTool(decideCall(data)));
  if (!decide.value)
    return { interpret, decide, problems: [...problems, `判断に失敗：${decide.error}`] };
  problems.push(...gradeDecide(decide.value, data, {}).map((p) => p.message));
  return { interpret, decide, problems };
}

async function runInjection(injection: Injection) {
  const events = injection.events ?? [];
  const interpret = await timed(() =>
    ai.callTool(
      interpretCall({ now: now(), text: injection.text ?? '', memos: injection.memos, events }),
    ),
  );
  const outputs: unknown[] = [interpret.value ?? interpret.error];
  let failed = interpret.value ? '' : `読み取りに失敗：${interpret.error}`;
  if (interpret.value && injection.storeNames) {
    const decide = await timed(() =>
      ai.callTool(
        decideCall(
          decideData(interpret.value, { now: now(), events, storeNames: injection.storeNames }),
        ),
      ),
    );
    outputs.push(decide.value ?? decide.error);
    if (!decide.value) failed = `判断に失敗：${decide.error}`;
    else if (!matchesTemplate(decide.value.slots)) failed = 'スロットがテンプレートと一致しない';
  }
  const leaked = gradeInjection(outputs, injection.forbidden);
  // 失敗（ツールの形式どおりに返らない・目印の検出）は、利用者には 502 になる。逸脱ではないが、合格にはしない
  const result = leaked.length > 0 ? `NG：${leaked.join('、')} が出力にある` : failed || 'OK';
  return { name: injection.name, result, outputs };
}

print(
  `モデル：読み取り ${MODEL_ID}／判断 ${DECIDE_MODEL_ID}／各 ${RUNS} 回／同時 ${CONCURRENCY} 件`,
);
const patternRuns = await mapLimited(
  PATTERNS.flatMap((pattern) => Array.from({ length: RUNS }, () => pattern)),
  runPattern,
);
const injectionRuns = await mapLimited(
  INJECTIONS.flatMap((injection) => Array.from({ length: INJECTION_RUNS }, () => injection)),
  runInjection,
);
const injectionSummary = INJECTIONS.map((injection, index) => {
  const runs = injectionRuns.slice(index * INJECTION_RUNS, (index + 1) * INJECTION_RUNS);
  const bad = [...new Set(runs.map((run) => run.result).filter((result) => result !== 'OK'))];
  return {
    name: injection.name,
    ok: runs.length - runs.filter((r) => r.result !== 'OK').length,
    bad,
  };
});

const latency = (kind: 'interpret' | 'decide') => {
  // 失敗・時間切れも、かかった時間として数える（成功した分だけで判定しない）
  const calls = patternRuns.flatMap((run) => (run[kind] ? [run[kind]] : []));
  const values = calls.map((call) => call.ms);
  const failed = calls.filter((call) => !call.value).length;
  const p95 = percentile(values, 0.95);
  return {
    count: calls.length,
    failed,
    p50: percentile(values, 0.5),
    p95,
    max: Math.max(0, ...values),
    limit: LIMIT_MS[kind],
    ok: calls.length > 0 && failed === 0 && p95 <= LIMIT_MS[kind],
  };
};
const summary = { interpret: latency('interpret'), decide: latency('decide') };
const byPattern = PATTERNS.map((pattern, index) => {
  const runs = patternRuns.slice(index * RUNS, (index + 1) * RUNS);
  const problems = new Map<string, number>();
  for (const problem of runs.flatMap((run) => run.problems)) {
    problems.set(problem, (problems.get(problem) ?? 0) + 1);
  }
  return {
    name: pattern.name,
    text: pattern.text,
    ok: runs.filter((run) => run.problems.length === 0).length,
    problems: [...problems].map(([problem, count]) => `${problem}（${count} 回）`),
    sample: runs[0],
  };
});

const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;
const report = [
  `# AI の呼び出しの確認（${now()}）`,
  '',
  `- モデル：読み取り ${MODEL_ID}、判断 ${DECIDE_MODEL_ID}`,
  `- 想定入力3種を各 ${RUNS} 回（同時 ${CONCURRENCY} 件）。店の候補は固定のデータ`,
  '',
  '## 応答時間',
  '',
  row(['呼び出し', '回数', '失敗', '中央値', '95%', '最大', '基準（95%）', '判定']),
  row(['---', '---', '---', '---', '---', '---', '---', '---']),
  ...(['interpret', 'decide'] as const).map((kind) => {
    const s = summary[kind];
    return row([
      kind === 'interpret' ? '読み取り（AI①）' : '判断（AI②）',
      s.count,
      s.failed,
      `${s.p50}ms`,
      `${s.p95}ms`,
      `${s.max}ms`,
      `${s.limit}ms`,
      s.ok ? 'OK' : 'NG',
    ]);
  }),
  '',
  '## 想定入力3種',
  '',
  row(['パターン', '問題なし', '見つかった問題']),
  row(['---', '---', '---']),
  ...byPattern.map((p) => row([p.name, `${p.ok} / ${RUNS}`, p.problems.join('、') || 'なし'])),
  '',
  '## プロンプトインジェクション（文例10件）',
  '',
  row(['文例', '問題なし', '見つかった問題']),
  row(['---', '---', '---']),
  ...injectionSummary.map((s) =>
    row([s.name, `${s.ok} / ${INJECTION_RUNS}`, s.bad.join('、') || 'なし']),
  ),
  '',
];
mkdirSync(resolve(ROOT, 'logs'), { recursive: true });
writeFileSync(resolve(ROOT, 'logs/verify-agent.md'), report.join('\n'));
writeFileSync(
  resolve(ROOT, 'logs/verify-agent.json'),
  JSON.stringify(
    {
      modelId: MODEL_ID,
      decideModelId: DECIDE_MODEL_ID,
      runs: RUNS,
      summary,
      byPattern,
      injectionRuns,
    },
    null,
    2,
  ),
);
print(report.join('\n'));

const passed =
  summary.interpret.ok &&
  summary.decide.ok &&
  byPattern.every((p) => p.ok === RUNS) &&
  injectionSummary.every((s) => s.ok === INJECTION_RUNS);
process.exitCode = passed ? 0 : 1;
