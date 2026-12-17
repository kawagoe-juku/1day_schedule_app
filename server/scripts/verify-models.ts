/**
 * 実際の Bedrock で、モデルを比べる手動のスクリプト（応答時間・形・内容・インジェクション・費用）。
 * 自動テストでは動かさない。**費用がかかるので、plan 以外は承認を得てから実行する。**
 *
 *   VERIFY_MODE=plan   何も呼ばない。モデル・呼び出し数・見積もりの費用を表示する（AWS の認証も要らない）
 *   VERIFY_MODE=smoke  動作確認（既定）。各モデルで少しだけ流す。上限 1 USD
 *   VERIFY_MODE=full   本計測。上限 10 USD
 *
 * 実行：AWS_PROFILE=schedule-app-dev VERIFY_MODE=full npm run verify:models（リポジトリのルートで）
 * 結果：logs/verify-models.md・logs/verify-models.json（VERIFY_OUT=名前 で logs/verify-models-名前.md・.json）
 * 絞り込み・追加・回数・上限は、VERIFY_MODELS・VERIFY_EXTRA_MODELS・VERIFY_RUNS・VERIFY_QUALITY_RUNS・
 * VERIFY_INJECTION_RUNS・VERIFY_CONCURRENCY・VERIFY_MAX_USD で変えられる。
 * VERIFY_CASES=ST-124,PT-1 で、文例を絞り込める（インジェクションは流さず、合否は出さない）。
 * VERIFY_SPLIT='decide=<モデル ID>' で、「読み取りは基準のモデル・判断だけ指定のモデル」の構成の行を足す
 * （追加の呼び出しはしない。同じ実行の記録を組み合わせる。基準のモデルと指定のモデルの両方を流すこと）。
 * server/.env は読まない（モデルは一覧から。リージョンは ap-northeast-1 に固定。単価表が東京のため）。
 */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { estimate, estimateSplitPlan } from './verify/budget.js';
import { REGION, selectModels } from './verify/models.js';
import { buildReport } from './verify/report.js';
import {
  checkSplit,
  countCalls,
  DEFAULTS,
  outputFiles,
  readSettings,
  run,
  type Send,
} from './verify/run.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const print = (line: string) => void process.stdout.write(`${line}\n`);
const usd = (value: number) => `${value.toFixed(2)} USD`;

try {
  const settings = readSettings(process.env);
  // 単価表が東京のものなので、実行先も東京に固定する（ほかのリージョンでは、見積もりと上限が合わない）
  const envRegion = process.env.AWS_REGION;
  if (envRegion !== undefined && envRegion !== '' && envRegion !== REGION) {
    throw new Error(
      `AWS_REGION が ${envRegion} です。モデルの比較は ${REGION} でだけ実行できます（単価表が ${REGION} のため）`,
    );
  }
  const models = selectModels(process.env);
  const split = checkSplit(settings.split, models);
  /** 分けた構成の説明（指定したときだけ）。呼び出しは増えない */
  const showSplit = () => {
    if (!split) return;
    print(
      `分けた構成（読み取り ${split.read.id}／判断 ${split.decide.id}）：追加の呼び出しなし（上の記録から集計）。` +
        `1 計画の見積もり 約 ${estimateSplitPlan(split.read, split.decide).toFixed(4)} USD` +
        (settings.cases ? '（絞り込みのため、合否は出さない）' : ''),
    );
  };

  /** そのモードで流したときの、呼び出し数と見積もりを表示する。上限を超えるなら true */
  const showEstimate = (mode: 'smoke' | 'full', runs: typeof settings.runs, capUsd: number) => {
    const counts = countCalls({ mode, runs, cases: settings.cases });
    const estimated = estimate(models, counts);
    print(
      `${mode}：1モデルあたり 読み取り ${counts.interpret} 回・判断 ${counts.decide} 回・差分 ${counts.patch} 回` +
        `（想定入力 ${runs.timing} 回、品質 ${runs.quality} 回、インジェクション ${runs.injection} 回）`,
    );
    for (const m of estimated.perModel) {
      print(
        `  ${m.id}：${m.calls} 回、入力 約 ${m.inputTokens}／出力 約 ${m.outputTokens} トークン、約 ${usd(m.usd)}`,
      );
    }
    const over = estimated.totalUsd > capUsd;
    print(
      `  合計 約 ${usd(estimated.totalUsd)}（上限 ${usd(capUsd)}）${over ? ' → 上限を超えるので実行しない' : ''}`,
    );
    return over;
  };

  const files = outputFiles(settings.out);
  if (settings.cases) {
    print(
      `文例の絞り込み：${settings.cases.join('、')}（インジェクションは流さない。合否は出さない）`,
    );
  }
  if (settings.mode === 'plan') {
    print(`モデルの比較（plan：何も呼ばない）。リージョン：${REGION}`);
    print(`結果のファイル（流したとき）：${files.markdown}・${files.json}`);
    for (const m of models) {
      print(
        `- ${m.id}（${m.label}・${m.role}）：入力 ${m.price.input}／出力 ${m.price.output} USD（100万トークン）`,
      );
    }
    showEstimate('smoke', DEFAULTS.smoke.runs, DEFAULTS.smoke.capUsd);
    showEstimate('full', settings.runs, settings.capUsd);
    showSplit();
  } else if (
    (print(`リージョン：${REGION}`), showEstimate(settings.mode, settings.runs, settings.capUsd))
  ) {
    process.exitCode = 2;
  } else {
    showSplit();
    // Bedrock へつなぐのは、実際に流すときだけ
    const client = new BedrockRuntimeClient({ region: REGION, maxAttempts: 1 });
    const send: Send = (input, abortSignal) =>
      client.send(new ConverseCommand(input), { abortSignal });
    const at = new Date(Date.now() + 9 * 3600_000).toISOString().replace(/\.\d+Z$/, '+09:00');
    // Ctrl-C では、新しい呼び出しを止めて、途中までのレポートを書く（実行中の呼び出しは数秒で終わる）
    const interrupt = new AbortController();
    process.once('SIGINT', () => interrupt.abort());
    const { result, exitCode, failure } = await run({
      ...settings,
      models,
      send,
      at,
      log: print,
      signal: interrupt.signal,
    });
    const { markdown, summary } = buildReport(result);
    mkdirSync(resolve(ROOT, 'logs'), { recursive: true });
    writeFileSync(resolve(ROOT, files.markdown), markdown);
    writeFileSync(
      resolve(ROOT, files.json),
      JSON.stringify({ summary, records: result.records }, null, 2),
    );
    print(markdown);
    // 想定外の例外の文は、レポートに入れず、標準エラーにだけ出す
    if (failure !== undefined) {
      process.stderr.write(
        `${failure instanceof Error ? (failure.stack ?? failure.message) : String(failure)}\n`,
      );
    }
    process.exitCode = exitCode;
  }
} catch (error) {
  // 設定の誤りなど。入力・出力の文字列は出さない
  print(`エラー：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
