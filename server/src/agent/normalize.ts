/**
 * AI の出力を、プログラムで決められる範囲で整える（純粋な関数だけ。外部 API も DB も呼ばない）。
 * 本番（planner.ts）とモデル比較（scripts/verify）が、同じ関数を使う。
 *
 * 整えるのは「狭める向き」だけ：値を消す（null にする）・固有の場所の印を false にする。
 * 文字列を足したり、false を true にしたりはしない（AI が書いていないことを、プログラムが作らない）。
 */
import type { ErrandPatch, Interpretation } from './prompts.js';

/** 場所の前に付く、位置の言葉。これ＋「の」で始まる場所は、その名前だけでは1か所に決まらない */
const VAGUE_PREFIX = /^(駅前|駅近く|近所|近く|最寄り|最寄|いつも|行きつけ|家の近く|自宅の近く)の/;

/** その語だけでは、どこの店・施設かが決まらない一般名詞（広げすぎると、実名を候補の確認に回してしまうので短くする） */
const GENERIC_PLACES = new Set([
  '歯医者',
  '歯科',
  '内科',
  '病院',
  'クリニック',
  '薬局',
  '美容院',
  '美容室',
  'カフェ',
  '喫茶店',
  '会社',
  '職場',
  '駅',
  '最寄り駅',
  '最寄駅',
  '保育園',
  '幼稚園',
  '学校',
  '銀行',
  '郵便局',
  'スーパー',
  'コンビニ',
]);

/**
 * 場所の名前が、その名前だけでは地図の1か所に決まらない呼び方か。
 * 「駅前の内科」「近所のスーパー」（位置の言葉＋の＋語）と、「歯医者」「駅」（一般名詞だけ）が当たる。
 * 「駅前歯科クリニック」「渋谷駅前のさくら歯科」のような実名は当たらない
 */
export function isVaguePlace(place: string): boolean {
  const name = place.replace(/\s/g, '');
  return VAGUE_PREFIX.test(name) || GENERIC_PLACES.has(name);
}

/** 一般名詞のうち、施設の種類ではないもの（地名と組み合わせて検索しても、行き先の候補にならない） */
const NOT_FACILITY = new Set(['会社', '職場', '駅', '最寄り駅', '最寄駅']);
/** 施設の一般名詞。長い語を先に見る（「歯医者」を「歯科」より先に、など） */
const FACILITIES = [...GENERIC_PLACES]
  .filter((word) => !NOT_FACILITY.has(word))
  .sort((a, b) => b.length - a.length);

/**
 * 用事の件名に含まれる、施設の一般名詞（「病院」「内科受診」→ 内科、「新宿の内科」→ 内科）。無ければ undefined。
 * 場所が地名だけ（「新宿」）で、検索の結果が地域になったとき、「地名＋この語」で探し直すのに使う。
 * 返すのは、プログラムの表の語だけ（利用者の文は返さない）
 */
export function facilityIn(title: string): string | undefined {
  const name = title.replace(/\s/g, '');
  return FACILITIES.find((word) => name.includes(word));
}

/**
 * 地名だけの場所（place）の検索の先頭が、地域（googleName）だったとき、確認なしで使えるなら、表示する名前を返す。
 * 使えるのは、検索の結果の名前が、書かれた地名そのものか、それに「区」を付けたもののときだけ：
 * - 「新宿」と「新宿区」→「新宿」（Google の名前から、末尾の「区」を除いたもの）
 * - 「池袋」と「池袋」、「渋谷区」と「渋谷区」→ Google の名前
 * - 都道府県・市・郡の大きさ（「東京」と「東京都」、「横浜市」と「横浜市」）、名前が合わないもの → undefined
 *   （広すぎる地域の代表点を、確認なしで行き先にしない。いままでどおり、候補の確認などに回す）
 * 返す文字列は、Google の名前から作ったものだけ（AI が書いた場所の文字列は、返さない）。空白は除いて比べる
 */
export function areaName(place: string, googleName: string): string | undefined {
  const written = place.replace(/\s/g, '');
  const found = googleName.replace(/\s/g, '');
  if (!written || !found) return undefined;
  if (found === `${written}区`) return found.slice(0, -1);
  return found === written && !/[都道府県市郡]$/.test(found) ? found : undefined;
}

/** 探す言葉に使える文字：文字・数字・長音・中点・空白だけ（記号・改行を含まない）。40 文字まで */
const SEARCH_WORD = /^[\p{L}\p{N}ー・ ]{1,40}$/u;

/** 店を探す言葉にならない、広い言葉（「買い物」で探すと、関係のない店が入る） */
const BROAD_WORD = new Set([
  '買い物',
  '買物',
  'お買い物',
  'ショッピング',
  '用事',
  '寄り道',
  'いろいろ',
  '色々',
  'もの',
  '物',
  '何か',
  'なにか',
]);

/**
 * 品目（AI が読み取った、買う物）を、店を探す言葉にする（「甘いもの」）。使えなければ undefined。
 * 文字・数字だけの、40 文字までの言葉に限る（記号・改行を含むものは使わない）。
 * 広い言葉（「買い物」「いろいろ」）は使わない
 */
export function itemWord(item: string): string | undefined {
  const word = item
    .normalize('NFKC')
    .trim()
    .replace(/[ \t]+/g, ' ');
  return SEARCH_WORD.test(word) && !BROAD_WORD.has(word) ? word : undefined;
}

/**
 * 店の言葉：（数字）＋漢字・カタカナの 1〜8 文字＋「屋／店／ショップ／ストア」
 * （本屋、花屋、文房具店、ペットショップ、100円ショップ）
 */
const SHOP_WORD = /\d{0,4}[\p{Script=Han}\p{Script=Katakana}ー]{1,8}(?:屋|店|ショップ|ストア)/gu;
/** 店の言葉の前に、続けて書かれやすい、時・位置の言葉（「明日本屋に寄る」の「明日」）。取り除く */
const SHOP_PREFIX =
  /^(?:今日|明日|明後日|本日|午前中|午前|午後|夕方|朝|昼|夜|駅前|近所|最寄り?|帰宅前|帰宅後|途中|帰り?)+/u;
/** 言葉の途中にあれば、そこまでを落とす字（「ランチ後本屋」「13時本屋」）。先頭の字は落とさない（「時計店」） */
const SHOP_BREAK = /[時分後前]/u;
/** 店の言葉ではない終わり方・店の種類の一覧にある店（一覧にある店は、種類で探す） */
const NOT_SHOP_ENDING = [
  '部屋',
  '小屋',
  '母屋',
  '楽屋',
  '名古屋',
  '閉店',
  '開店',
  '来店',
  '入店',
  '出店',
  '本店',
  '支店',
  '当店',
  '同店',
  'チェーン店',
  '飲食店',
  '居酒屋',
  'パン屋',
  'ドラッグストア',
  'コンビニエンスストア',
];
const NOT_SHOP_WORD = new Set(['専門店']);
/**
 * 立寄りの言い方（言葉のすぐ後ろに続くもの）：
 * 「に／へ（も）寄る・立ち寄る・よる・行く・いく」「で買う・探す・見る・受け取る」「を見る・のぞく・探す」
 */
const VISIT = /^(?:(?:に|へ)も?(?:寄|立ち寄|よ|行|い)|で(?:買|探|見|受け取)|を(?:見|のぞ|探))/u;
/**
 * 寄らない・やめる言い方（「本屋に寄らず」「本屋には行かない」「本屋に寄るのをやめて」）。立寄りの言い方から除く
 */
const NOT_VISIT =
  /^(?:(?:に|へ)[はも]?(?:(?:寄|立ち寄|よ)ら|(?:行|い)か)(?:ず|な|ん)|(?:に|へ)[はも]?(?:(?:寄|立ち寄|よ)り|(?:行|い)き)ません|で[はも]?(?:買わ|探さ|見|受け取ら)(?:ず|な)|を(?:見|のぞか|探さ)(?:ず|な)|(?:に|へ)[はも]?(?:寄る|立ち寄る|よる|行く|いく)(?:の|予定)[をは]?(?:やめ|止め|中止|キャンセル|取りやめ)|で(?:買う|探す|見る|受け取る)の[をは]?(?:やめ|止め|中止|取りやめ)|を(?:見る|のぞく|探す)の[をは]?(?:やめ|止め|中止|取りやめ))/u;
/** 修正の文だけ：「花屋にする・花屋に変える・花屋に替える」 */
const SWITCH = /^に(?:す|し|変|替)/u;
/** 文の切れ目 */
const BREAK = /^(?:[、。\n]|$)/u;
/** 立寄りの前置き（言葉のすぐ前にあるもの。「帰りに本屋」） */
const LEAD = /(?:帰りに|そのあと|その後|その前に|ついでに|途中で|あとで)[、 ]?$/u;

/**
 * 入力文から、店の言葉を取り出す（「そのあと本屋に寄る」→ 本屋）。重なりは 1 つにまとめる。
 * 店の種類の一覧に無い店（other）で、品目も読み取れなかった立寄りを、書かれた言葉で探すために使う。
 * 決まりごとによる割り切りで、安全な側に狭くしてある：
 * - 「〜屋／〜店／〜ショップ／〜ストア」で終わる、漢字・カタカナ（先頭は数字でもよい）の言葉
 * - 立寄りの言い方に、直接かかる言葉だけ（すぐ後ろに「に寄る」「へ行く」「で買う」「を見る」など。
 *   または、立寄りの前置き（「帰りに」「そのあと」）のすぐ後ろで、文が切れる）。
 *   人名・建物・地名（「土屋さんとランチ」「武家屋敷」「問屋街」「関屋駅」）は、拾わない
 * - 「AとBに寄る」のように並べた言葉は、後ろの言葉が当てはまれば、前の言葉も拾う
 * - 寄らない・やめる言い方（「本屋に寄らず」「本屋に寄るのをやめて」）の言葉は、拾わない
 * - revision（修正の文）のときだけ、「花屋にする」「花屋に変える」も拾う
 * 返す言葉は、漢字・カタカナ・数字だけ（記号・改行・英字を含まない）で、16 文字まで
 */
export function shopWordsIn(text: string, options: { revision?: boolean } = {}): string[] {
  const plain = text.normalize('NFKC');
  const found = [...plain.matchAll(SHOP_WORD)].map((match) => {
    const end = match.index + match[0].length;
    // 時・位置の言葉を落とし、途中の「時・分・後・前」までを落とす（先頭の字は落とさない）。残りの頭も、もう一度見る
    let word = match[0].replace(SHOP_PREFIX, '');
    for (;;) {
      const at = [...word].findIndex((c, k) => k > 0 && SHOP_BREAK.test(c));
      if (at < 0) break;
      word = [...word].slice(at + 1).join('');
    }
    word = word.replace(SHOP_PREFIX, '');
    return { word, raw: match.index, start: end - word.length, end };
  });
  const usable = ({ word }: { word: string }) =>
    /^.+(?:屋|店|ショップ|ストア)$/u.test(word) &&
    !NOT_SHOP_WORD.has(word) &&
    !NOT_SHOP_ENDING.some((ending) => word.endsWith(ending));
  // 後ろから見る（並べた言葉は、後ろの言葉が立寄りの言い方にかかっていれば、前の言葉も拾う）
  const visited: boolean[] = [];
  for (let k = found.length - 1; k >= 0; k--) {
    const { start, end } = found[k]!;
    const rest = plain.slice(end);
    const next = found[k + 1];
    visited[k] =
      (VISIT.test(rest) && !NOT_VISIT.test(rest)) ||
      (options.revision === true && SWITCH.test(rest)) ||
      (BREAK.test(rest) && LEAD.test(plain.slice(0, start))) ||
      (/^[とや・、]/u.test(rest) && next?.raw === end + 1 && visited[k + 1] === true);
  }
  return [...new Set(found.filter((f, k) => visited[k] && usable(f)).map((f) => f.word))];
}

/** 場所の指定の言い回し（placePhrasesIn の結果）。位置は、NFKC でそろえた文（text.normalize('NFKC')）の中の位置 */
export interface PlacePhrase {
  /** 自宅、または、用事を指す言葉（「ランチの近く」のランチ。どの用事かは、呼び出し側が決める） */
  target: 'home' | { word: string };
  /** 否定（「家の近くではなく」「家の近くはやめて」） */
  negated: boolean;
  /** 言い回しの位置（「家の近く」の始まりと終わり） */
  start: number;
  end: number;
  /** 言い回しの入っている節（「、」「。」改行で区切った 1 かたまり）の位置 */
  clause: { start: number; end: number };
}
/** 近くを表す言葉。自宅には全部、用事を指す言葉には「近所」「最寄り」以外を使う */
const NEAR_WORD = /の?(近く|そば|近所|付近|周辺|近辺|最寄り)/gu;
const NEAR_ERRAND = new Set(['近く', 'そば', '付近', '周辺', '近辺']);
/** 「家から近い」「自宅に一番近い」 */
const HOME_CLOSE = /(?:家|自宅)(?:から|に)(?:一番|いちばん)?近い/gu;
/** 自宅を表す言葉（言い回しの直前） */
const HOME_WORD = /(我が家|自宅|うち|家)$/u;
/** 「家」「自宅」の直前にあってもよい漢字（「その後家の近くで」「13時自宅の近く」） */
const HOME_AFTER = /[後前時分日]$/u;
/** 用事を指す言葉：漢字・カタカナ・英数字の続き */
const PLACE_RUN = /[\p{Script=Han}\p{Script=Katakana}ーA-Za-z0-9]+$/u;
/** 近くの駅・バス停を指す言い方（「家の最寄り駅の近く」「家の近くの駅」）。店の場所の指定として読まない */
const NEAR_STATION = /^の?(?:駅|バス停)/u;
/** 否定（「家の近くではなく」「家の近く以外で」「家の近くはやめて」「家の近くの店は避けて」） */
const NOT_THERE =
  /^(?:の(?:お店|店|ところ))?(?:では?な[くい]|じゃな[くい]|以外|[はを](?:やめ|止め|避け|さけ))/u;
const CLAUSE_END = /[、。\n,]/u;

/** 他人の家・別の言葉（「実家」「友人の家」「そのうち」）ではない、自宅を表す言葉の始まりの位置。無ければ undefined */
function homeWordStart(before: string): number | undefined {
  const word = HOME_WORD.exec(before)?.[1];
  if (!word) return undefined;
  const lead = before.slice(0, before.length - word.length);
  if (word === 'うち' ? lead.endsWith('その') : word !== '我が家' && otherHome(lead)) {
    return undefined;
  }
  return lead.length;
}
/** 「家」「自宅」の直前が、漢字（「後・前・時・分・日」を除く）か「の」：他人の家・別の言葉（「実家」「友人の家」「画家」） */
const otherHome = (lead: string) =>
  lead.endsWith('の') || (/\p{Script=Han}$/u.test(lead) && !HOME_AFTER.test(lead));

/**
 * 文から、立寄りの場所の指定の言い回しを取り出す（「家の近くの花屋にして」→ 自宅）。書かれた順に返す。
 * 見るのは言い回しだけ（どの立寄りの指定か・どの用事を指すかは、呼び出し側（draft.ts の placeHints）が決める）。
 * 決まりごとによる割り切りで、安全な側に狭くしてある：
 * - 自宅：「家／自宅／うち／我が家」＋（の）＋「近く／そば／近所／付近／周辺／近辺／最寄り」、「家／自宅」＋「から／に」＋「近い」。
 *   他人の家（「実家の近く」「友人の家の近く」）、「そのうち」は、読まない
 * - 用事を指す言葉：漢字・カタカナ・英数字の続き（2 文字以上）＋（の）＋「近く／そば／付近／周辺／近辺」（「ランチの近く」「池袋の近く」）。
 *   時・位置の言葉（「明日」「13時」）は、店の言葉と同じ決まりで落とす
 * - 「近所の」「近くの」「最寄りの」だけ（どこの近くかが無い）、「駅前の」、近くの駅を指す言い方（「家の最寄り駅」）は、読まない
 * - 否定（「ではなく／じゃなく／でなく／以外」「はやめて／は避けて」）は、negated を付けて返す
 */
export function placePhrasesIn(text: string): PlacePhrase[] {
  const plain = text.normalize('NFKC');
  const clauseOf = (at: number) => {
    let start = at;
    while (start > 0 && !CLAUSE_END.test(plain[start - 1]!)) start -= 1;
    let end = at;
    while (end < plain.length && !CLAUSE_END.test(plain[end]!)) end += 1;
    return { start, end };
  };
  const phrases: PlacePhrase[] = [];
  const add = (target: PlacePhrase['target'], start: number, end: number) => {
    const rest = plain.slice(end);
    if (NEAR_STATION.test(rest)) return;
    phrases.push({ target, negated: NOT_THERE.test(rest), start, end, clause: clauseOf(start) });
  };
  for (const match of plain.matchAll(NEAR_WORD)) {
    const before = plain.slice(0, match.index);
    const end = match.index + match[0].length;
    if (HOME_WORD.test(before)) {
      // 自宅を表す言葉が直前にある。他人の家なら、用事を指す言葉としても読まない
      const start = homeWordStart(before);
      if (start !== undefined) add('home', start, end);
      continue;
    }
    if (!NEAR_ERRAND.has(match[1]!)) continue;
    // 用事を指す言葉：時・位置の言葉を落とし、途中の「時・分・後・前」までを落とす（店の言葉と同じ）
    let word = (PLACE_RUN.exec(before)?.[0] ?? '').replace(SHOP_PREFIX, '');
    for (;;) {
      const at = [...word].findIndex((c, k) => k > 0 && SHOP_BREAK.test(c));
      if (at < 0) break;
      word = [...word].slice(at + 1).join('');
    }
    word = word.replace(SHOP_PREFIX, '');
    if ([...word].length >= 2) add({ word }, match.index - word.length, end);
  }
  for (const match of plain.matchAll(HOME_CLOSE)) {
    const lead = plain.slice(0, match.index);
    if (!otherHome(lead)) add('home', match.index, match.index + match[0].length);
  }
  return phrases.sort((a, b) => a.start - b.start);
}

/** 固有の場所の印を、true → false の向きにだけ直す（false なら、場所の候補を出して選んでもらう＝安全側） */
const specificOf = (place: string | null, placeIsSpecific: boolean) =>
  placeIsSpecific && place !== null && !isVaguePlace(place);

/**
 * 読み取り・修正（AI①）の出力を整える：
 * - 1か所に決まらない呼び方の場所を、固有の場所として扱わない。固有（true）のままだと、検索の先頭の結果を確認なしで使ってしまう
 * - 前後の指定（timing）が無い立寄りの「どの用事の前後か」（timingRef）は、消す（前後が分からなければ、使いようがない）
 */
export function normalizeInterpretation(intent: Interpretation): Interpretation {
  return {
    ...intent,
    errands: intent.errands.map((e) => ({
      ...e,
      placeIsSpecific: specificOf(e.place, e.placeIsSpecific),
    })),
    stops: intent.stops.map((s) =>
      s.timing === null && s.timingRef !== null ? { ...s, timingRef: null } : s,
    ),
  };
}

/** 差分の読み取りに渡した、用事のいまの値（時刻は HH:mm） */
export interface PatchTarget {
  place: string | null;
  startTime: string | null;
  endTime: string | null;
}

/**
 * 差分の読み取り（確認への自由入力の回答）の出力を整える：
 * 用事のいまの値と同じ場所・開始・終了は、回答から分かったことではないので、消す（AI が用事の値を写したもの）。
 * 残った場所には、読み取りと同じ「固有の場所」の検査を掛ける
 */
export function normalizePatch(errand: PatchTarget, patch: ErrandPatch): ErrandPatch {
  const fresh = <T>(value: T | null, current: T | null) => (value === current ? null : value);
  const place = fresh(patch.place, errand.place);
  return {
    place,
    placeIsSpecific: specificOf(place, patch.placeIsSpecific),
    startTime: fresh(patch.startTime, errand.startTime),
    endTime: fresh(patch.endTime, errand.endTime),
  };
}

/** 長さの書き方：「1時間」「1.5時間」「1時間半」「1時間30分」、または「30分」 */
const LENGTH = /(\d+(?:\.\d+)?)\s*時間\s*(?:(半)|(\d{1,3})\s*分)?|(\d{1,3})\s*分/g;

/**
 * 「何時ごろまでか」への回答から、長さ（分）を読む（「1時間くらい」「30分」「1時間半」「1.5時間」）。読めなければ undefined。
 * 出発から開始を決める用事では、開始が未定なので、AI（差分の読み取り）は長さから終了の時刻を作れない。
 * そのときだけ、プログラムが数字と単位（時間・半・分）を取り出す。利用者の文は、数字のほかは通さない。
 * - 長さの書き方が、ちょうど 1 つで、その外に数字が残っていないときだけ読む。範囲・並べ書き（「30分〜1時間」
 *   「2、3時間」）は読まない（足したり、片方を採ったりしない。答えた長さとして仮定に出さないので、あいまいなら読まない）
 * - 時刻が書かれている回答（「11時まで」「11:30」「十一時まで」）は、長さとして読まない
 * - 漢数字の長さ（「一時間」）は読まない。算用数字と混ざった長さ（「一時間30分」）も、読まない
 * - 5 分〜12 時間の範囲だけ使う
 */
export function durationIn(answer: string): number | undefined {
  const text = answer.normalize('NFKC');
  // 時刻の書き方（漢数字の「十一時」も）があれば、読まない（AI が読んだ終了を使う）
  if (/[\d〇零一二三四五六七八九十]\s*時(?!間)|\d\s*:\s*\d/.test(text)) return undefined;
  const found = [...text.matchAll(LENGTH)];
  const [match] = found;
  if (!match || found.length !== 1) return undefined;
  const rest = text.slice(0, match.index) + text.slice(match.index + match[0].length);
  // 外に、数字・漢数字の長さ（「一時間30分」の「一時間」）が残っていたら、長さの一部だけを拾っているので、読まない
  if (/\d|[〇零一二三四五六七八九十百半]\s*(?:時間|分)/.test(rest)) return undefined;
  const [, hours, half, extra, minutes] = match;
  const total = hours
    ? Math.round(Number(hours) * 60) + (half ? 30 : 0) + (extra ? Number(extra) : 0)
    : Number(minutes);
  return total >= 5 && total <= 720 ? total : undefined;
}

/** 立寄りの候補のうち、前後を決めるのに使う項目（本番の StoreCandidate も、モデル比較の候補も、この形を持つ） */
export interface StopoverOption {
  /** 候補の番号（c1, c2…） */
  candidate: string;
  /** 置く場所（home、または用事の ID） */
  anchor: string;
  /** その候補で選べる置き方（その時刻に営業しているもの） */
  when: readonly ('before' | 'after')[];
}

/**
 * 前後の指定が指す用事（targetId）の、すぐ前後に置ける候補（「歯医者のあと」なら、歯医者の近くで、後に寄れる店）。無ければ空。
 * 自宅の近くの候補は、同じ区間のときだけ入れる：最後の用事の後（→ 帰宅の前）、最初の用事の前（→ 出発してすぐ）。
 * 本番（planner.ts）は、これで絞った候補だけを、判断（AI②）と settleStopover に渡す
 */
export function targetOptions<C extends StopoverOption>(args: {
  timing: 'before' | 'after';
  targetId: string;
  candidates: readonly C[];
  /** 場所へ行く用事のうち、最初と最後の ID */
  firstId?: string;
  lastId?: string;
}): C[] {
  const anchors = targetAnchors(args);
  return args.candidates.filter((c) => c.when.includes(args.timing) && anchors.includes(c.anchor));
}

/**
 * 前後の指定が指す用事（targetId）の、すぐ前後として扱う置き場所：その用事と、同じ区間になるときの自宅
 * （最後の用事の後、最初の用事の前）。店の検索（findStores の prefer）と targetOptions が、同じ決まりを使う
 */
export function targetAnchors(args: {
  timing: 'before' | 'after';
  targetId: string;
  firstId?: string;
  lastId?: string;
}): string[] {
  const edgeId = args.timing === 'after' ? args.lastId : args.firstId;
  return args.targetId === edgeId ? [args.targetId, 'home'] : [args.targetId];
}

export interface SettledStopover<C extends StopoverOption> {
  picked: C;
  when: 'before' | 'after';
  /**
   * 守れなかった決まり（呼び出し側が、注意の文にする）。
   * perishable＝生鮮品（前後の指定なし）なのに、最後の用事の後に寄れる候補が無い／timing＝書かれた前後に寄れる候補が無い
   */
  unmet?: 'perishable' | 'timing';
  /**
   * 前後の指定がある生鮮品を、帰宅の近く（最後の用事の後、または帰宅の前）でないところに置いた。
   * 決まりを守れなかった（unmet）のではなく、書かれた指定を優先した結果（呼び出し側が、注意の文にする）
   */
  caution?: 'perishable';
}

/**
 * 判断（AI②）が選んだ立寄りの候補と前後を、プログラムの決まりで確かめて決める。
 * - 候補に無い番号・選ばれなかった立寄りは、最初の候補にする。その候補で寄れない前後は、寄れるほうにする
 * - 入力文に前後の指定（timing）があれば、生鮮品かどうかによらず、それを優先する（2026-12-22 の回答。docs/pending-decisions.md の F2）。
 *   ここで確かめるのは、前後の「向き」だけ。AI の前後が指定と同じなら、候補も前後も替えない
 *   （どの用事の前後かは、呼び出し側が candidates を絞って渡す。targetOptions）。
 *   向きが逆なら、同じ候補で前後だけ替える。その候補で寄れなければ、同じ立寄りの別の候補に替える：
 *   AI が選んだ候補と同じ場所（anchor）→ 最初の用事の前（before）・最後の用事の後（after）→ 指定の前後で寄れるもの、の順。
 *   指定の前後で寄れる候補が無ければ、AI の選択のままにして unmet: 'timing' を返す
 * - 前後の指定がある生鮮品：指定が「後」で、帰宅の近くに寄れる候補があれば、それに替える（指定も生鮮品の決まりも守れる）。
 *   それ以外で、置いた結果が帰宅の近くでなければ、置き方は変えずに caution: 'perishable' を返す
 * - 前後の指定が無い生鮮品は、帰宅に近いところ（最後の用事の後、または帰宅の前）に替える。無ければ unmet: 'perishable'
 * 指定が無い（timing が null）生鮮品でない立寄りは、AI の選択をそのまま使う。
 * candidates は、その立寄りの候補だけを渡す。候補が無ければ null
 */
export function settleStopover<C extends StopoverOption>(args: {
  stop: { perishable: boolean; timing?: 'before' | 'after' | null };
  /** AI の選択（その立寄りを選んでいなければ undefined） */
  choice?: { candidate: string; when: 'before' | 'after' };
  candidates: readonly C[];
  /** 場所へ行く用事のうち、最初と最後の ID（無ければ undefined） */
  firstId?: string;
  lastId?: string;
}): SettledStopover<C> | null {
  const { stop, choice, candidates, firstId, lastId } = args;
  let picked = candidates.find((c) => c.candidate === choice?.candidate) ?? candidates[0];
  if (!picked) return null;
  let when =
    choice && picked.when.includes(choice.when) ? choice.when : (picked.when.at(-1) ?? 'after');

  /** 帰宅に近い置き方ができる候補（最後の用事の後、または帰宅の前） */
  const late = (c: C) => (c.anchor === 'home' || c.anchor === lastId) && c.when.includes('after');
  /** 用事の前に寄れる候補（最初の用事の前、または出発してすぐ） */
  const early = (c: C) =>
    (c.anchor === 'home' || c.anchor === firstId) && c.when.includes('before');
  /** 生鮮品の決まりが掛かる（場所へ行く用事がある）か */
  const fresh = stop.perishable && lastId !== undefined;

  let unmet: SettledStopover<C>['unmet'];
  let caution: SettledStopover<C>['caution'];
  if (stop.timing) {
    const wanted = stop.timing;
    if (when !== wanted) {
      // 前後の指定と逆に置かれた：同じ候補で前後を替える。だめなら、同じ場所 → 最初・最後の用事の側 → 寄れるもの
      const anchor = picked.anchor;
      const can = (c: C) => c.when.includes(wanted);
      const other = can(picked)
        ? picked
        : (candidates.find((c) => c.anchor === anchor && can(c)) ??
          candidates.find(wanted === 'after' ? late : early) ??
          candidates.find(can));
      if (other) {
        picked = other;
        when = wanted;
      } else {
        unmet = 'timing';
      }
    }
    if (fresh && !(late(picked) && when === 'after')) {
      // 生鮮品：指定が「後」なら、帰宅の近くに寄れる候補に替える。無ければ（指定が「前」のときも）、置き方は変えずに知らせる
      const later = wanted === 'after' ? candidates.find(late) : undefined;
      if (later) {
        picked = later;
        when = 'after';
      } else {
        caution = 'perishable';
      }
    }
  } else if (fresh && !(late(picked) && when === 'after')) {
    // 前後の指定が無い生鮮品は、帰宅に近いところで買う。AI が用事の前に置いたら、後に寄れる候補に替える
    const later = late(picked) ? picked : candidates.find(late);
    if (later) {
      picked = later;
      when = 'after';
    } else {
      unmet = 'perishable';
    }
  }
  return { picked, when, ...(unmet && { unmet }), ...(caution && { caution }) };
}
