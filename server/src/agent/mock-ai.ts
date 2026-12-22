/**
 * AI のモック（MOCK_EXTERNAL=true のときだけ使う）。Bedrock を呼ばず、入力文を正規表現で粗く読む。
 * 手元で画面を一通り動かすための仮の出力で、読み取りの質は実物と違う。出力は実物と同じくスキーマを通す。
 */
import type { Ai, AiCall } from './ai.js';
import { STORE_LABEL, type InterpretInput, type StoreCategory } from './prompts.js';
import { SLOT_IDS } from './slots.js';

const ERRAND_WORDS = [
  '待ち合わせ',
  '打ち合わせ',
  '歯医者',
  '病院',
  '予約',
  '会議',
  'ランチ',
  '飲み会',
];
const VAGUE_PLACES = ['歯医者', '病院', 'カフェ'];
/** 買う物の語と、それを買う店の種類（長い語を先に見る） */
const ITEMS: [string, StoreCategory][] = [
  ['カレーの食材', 'supermarket'],
  ['排水口のネット', 'drugstore'],
  ['食材', 'supermarket'],
  ['牛乳', 'supermarket'],
  ['洗剤', 'drugstore'],
  ['パン', 'bakery'],
  ['卵', 'supermarket'],
  ['薬', 'drugstore'],
];
const STORE_WORDS: [RegExp, StoreCategory][] = [
  [/スーパー/, 'supermarket'],
  [/ドラッグストア/, 'drugstore'],
  [/パン屋/, 'bakery'],
];
const CANCEL = /買わなく|やめ|中止|キャンセル|行かない/;
/** 買い物を用事の前・後に寄るという指定（文のどこかにあれば、すべての立寄りに付ける） */
const timingOf = (text: string) =>
  /その前に|行く前に|行きに/.test(text)
    ? ('before' as const)
    : /そのあと|その後|終わったら|帰りに/.test(text)
      ? ('after' as const)
      : null;

const pad = (n: number) => String(n).padStart(2, '0');
/** 「9時に家を出て」「8時半に自宅を出る」：家を出る時刻（用事の開始にしない） */
const LEAVE = /(\d{1,2})時(?:(半)|(\d{1,2})分)?に(?:家|自宅)を出(?:発して|発し|て|る)?/;
/** 文の中の時刻。「N時まで」は end、それ以外の最初の時刻が start。end が無ければ、開始の1時間後にする */
function timesOf(text: string): { start: string | null; end: string | null } {
  const found = { start: null as string | null, end: null as string | null };
  for (const m of text.matchAll(/(\d{1,2})(?:時(?:(半)|(\d{1,2})分)?|:(\d{2}))(まで)?/g)) {
    const time = `${pad(Number(m[1]) % 24)}:${m[2] ? '30' : pad(Number(m[3] ?? m[4] ?? 0))}`;
    if (m[5]) found.end ??= time;
    else found.start ??= time;
  }
  if (!found.start && /夕方/.test(text)) found.start = '17:00';
  if (found.start)
    found.end ??= `${pad((Number(found.start.slice(0, 2)) + 1) % 24)}${found.start.slice(2)}`;
  return found;
}
const stationOf = (text: string) =>
  /([一-龠ァ-ヶー]{1,6}駅)/.exec(text.replace(/今日|明日/g, ''))?.[1] ?? null;
const dateOf = (text: string) =>
  /明後日|来週/.test(text)
    ? ('other' as const)
    : /明日/.test(text)
      ? ('tomorrow' as const)
      : /今日/.test(text)
        ? ('today' as const)
        : null;

/** 文から、店の種類ごとの買う物を読む（品目が分からない店は「買い物」） */
function stopsOf(text: string, memos: string[] = []) {
  const items = new Map<StoreCategory, string[]>();
  let rest = text;
  for (const [word, category] of ITEMS) {
    if (!rest.includes(word)) continue;
    rest = rest.replaceAll(word, '');
    // パンは、パン屋の指定が無ければスーパーで買う
    const store = category === 'bakery' && !text.includes('パン屋') ? 'supermarket' : category;
    items.set(store, [...(items.get(store) ?? []), word]);
  }
  for (const [pattern, category] of STORE_WORDS) {
    if (pattern.test(text) && !items.has(category)) items.set(category, ['買い物']);
  }
  if (items.size === 0 && text.includes('買')) items.set('supermarket', ['買い物']);
  const supermarket = items.get('supermarket');
  if (supermarket) supermarket.push(...memos);
  return [...items].map(([category, list]) => ({
    id: null as string | null,
    category,
    chain: null,
    perishable: category === 'supermarket',
    timing: timingOf(text),
    timingRef: null,
    items: list,
  }));
}

function interpret({ text: whole, memos }: InterpretInput) {
  const assumptions: string[] = [];
  // 家を出る時刻は、先に取り出して、文から外す（その時刻を、用事の開始と読まない）
  const leave = LEAVE.exec(whole);
  const departureTime = leave
    ? `${pad(Number(leave[1]) % 24)}:${leave[2] ? '30' : pad(Number(leave[3] ?? 0))}`
    : null;
  const text = whole.replace(LEAVE, '');
  const errands = text
    .split(/[。\n]/)
    .filter((s) => timesOf(s).start || ERRAND_WORDS.some((w) => s.includes(w)))
    .map((sentence) => {
      const title = ERRAND_WORDS.find((w) => sentence.includes(w)) ?? '用事';
      const station = stationOf(sentence);
      const times = timesOf(sentence);
      if (/夕方/.test(sentence)) assumptions.push('「夕方」を17:00と解釈しました');
      return {
        id: null,
        sameAs: null,
        title,
        kind: title === 'ランチ' ? 'meal' : title === '飲み会' ? 'party' : 'other',
        place: station ?? VAGUE_PLACES.find((w) => sentence.includes(w)) ?? null,
        placeIsSpecific: station !== null,
        startTime: times.start,
        endTime: times.end,
      };
    });
  const stops = stopsOf(text, memos);
  return {
    rejected: errands.length === 0 && stops.length === 0,
    date: dateOf(text) ?? 'today',
    mode: /車/.test(text.replace(/自転車|電車|号車/g, ''))
      ? 'car'
      : /自転車/.test(text)
        ? 'bicycle'
        : /徒歩|歩いて/.test(text)
          ? 'walk'
          : null,
    errands,
    stops,
    removedIds: [],
    departureTime,
    assumptions,
  };
}

interface CurrentErrand {
  id: string;
  title: string;
}
interface CurrentStop {
  id: string;
  category: StoreCategory;
}

/** 修正：取りやめ（用事・立寄り・品目）、開始の時刻の変更、ドラッグストアの追加だけを読む */
function revise({ text, current }: InterpretInput) {
  const { date, mode, purchaseItems } = current!;
  const currentErrands = current!.errands as CurrentErrand[];
  const currentStops = current!.stops as CurrentStop[];
  const removedIds: string[] = [];
  const errands: unknown[] = [];
  const stops: unknown[] = [];
  if (CANCEL.test(text)) {
    removedIds.push(...currentErrands.filter((e) => text.includes(e.title)).map((e) => e.id));
    for (const stop of currentStops) {
      const items = purchaseItems[stop.id] ?? [];
      const left = items.filter((item) => !text.includes(item));
      if (text.includes(STORE_LABEL[stop.category]) || (items.length > 0 && left.length === 0)) {
        removedIds.push(stop.id);
      } else if (left.length < items.length) {
        stops.push({ timing: null, ...stop, timingRef: null, items: left });
      }
    }
    if (removedIds.length === 0 && stops.length === 0 && text.includes('買')) {
      removedIds.push(...currentStops.map((s) => s.id));
    }
  } else {
    const { start, end } = timesOf(text);
    const first = currentErrands[0];
    if (start && first) errands.push({ ...first, sameAs: null, startTime: start, endTime: end });
    if (/ドラッグストア.*(寄|追加)/.test(text)) {
      stops.push({
        id: null,
        category: 'drugstore',
        chain: null,
        perishable: false,
        timing: timingOf(text),
        timingRef: null,
        items: ['買い物'],
      });
    }
  }
  return {
    rejected: false,
    date: dateOf(text) ?? date,
    mode,
    errands,
    stops,
    removedIds,
    departureTime: null,
    assumptions: [],
  };
}

/** 確認への自由入力の回答：時刻と駅名だけを読む（読めなければ、すべて null） */
function patch({ answer }: { answer: string }) {
  const { start, end } = timesOf(answer);
  const station = stationOf(answer);
  return { place: station, placeIsSpecific: station !== null, startTime: start, endTime: end };
}

/** 判断：全スロットに定型の文、立寄りごとに先頭の候補（後に寄れるなら後） */
function decide(data: { candidates: { stopId: string; candidate: string; when: string[] }[] }) {
  return {
    slots: SLOT_IDS.map((slot) => ({ slot, decision: '問題なし（モック）' })),
    stopovers: [...new Set(data.candidates.map((c) => c.stopId))].map((stopId) => {
      const first = data.candidates.find((c) => c.stopId === stopId)!;
      return { stopId, candidate: first.candidate, when: first.when.at(-1) };
    }),
  };
}

export function createMockAi(): Ai {
  return {
    async callTool<T>(call: AiCall<T>): Promise<T> {
      const answer =
        call.operation === 'interpret'
          ? interpret(call.data as InterpretInput)
          : call.operation === 'revise'
            ? revise(call.data as InterpretInput)
            : call.operation === 'patch'
              ? patch(call.data as { answer: string })
              : decide(call.data as Parameters<typeof decide>[0]);
      return call.schema.parse(answer);
    },
  };
}
