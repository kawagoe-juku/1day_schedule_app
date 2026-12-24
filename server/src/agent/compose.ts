/**
 * 行動計画の組み立て。用事・立寄り（店は選択済み）と移動の結果から、時刻つきの行動項目を作る。
 *
 * - 時刻と行動項目は、すべてここ（プログラム）が決める。AI の出力は使わない
 * - 外部 API は直接呼ばない。移動は、渡された travel（lookup.ts の createTravel）で取得する
 * - 外出＝自宅を出てから自宅に戻るまで。区間＝外出の中の1つの移動（自宅→用事、用事→用事、用事→自宅）
 * - 区間の中は「出発地 →（出発地側の立寄り）→ 主な移動 →（到着地側の立寄り）→ 到着地」
 * - ふつうは、用事の開始に間に合うよう、到着から逆算する。家を出る時刻が決まっていて、最初の用事の開始が
 *   決まっていないとき（fixedDeparture と floating）だけ、最初の区間を出発から順に組み、到着をその用事の開始にする
 *   （終了は、開始＋元の長さ。終了の時刻が書かれていれば（fixedEnd）、その時刻のまま）
 * - うまくいかない区間（出発が過去・時間が足りない・店が営業時間外など）の取り直しは、全体で1巡だけ
 */
import {
  distanceMeters,
  isOpenDuring,
  type LatLng,
  type OpeningPeriod,
} from '../adapters/google-maps.js';
import type { SlotType } from './slots.js';
import { atJst, jstDate, jstTime as hhmm, MINUTE } from './time.js';

export type Mode = 'train' | 'walk' | 'bicycle' | 'car';
/** 利用者の優先条件 */
export type Priority = 'on_time' | 'save_money' | 'points';

export interface TravelRequest {
  from: LatLng;
  to: LatLng;
  mode: Mode;
  /** どちらも無ければ、所要時間だけを求める */
  departAt?: Date;
  arriveBy?: Date;
  /** 外部 API を呼ばず、直線距離からの概算で返す（残り時間が無いとき） */
  offline?: boolean;
}

/** API 仕様（openapi.yaml）の RouteStep と同じ形 */
export interface RouteStep {
  instruction: string;
  transportMode: Mode;
  lineName?: string;
  fromStation?: string;
  toStation?: string;
  departureTime?: string;
  arrivalTime?: string;
  distanceMeters?: number;
  durationMinutes?: number;
  /** 区間の始点・終点（駅など）。地図の線とピンに使う。電車の経路の区間にだけ付く */
  fromLocation?: LatLng;
  toLocation?: LatLng;
}

/** 1つの移動。時刻表のある移動（電車）だけ、departure・arrival を持つ */
export interface Leg {
  mode: Mode;
  minutes: number;
  departure?: Date;
  arrival?: Date;
  distanceMeters?: number;
  fareYen?: number;
  polyline?: string;
  steps: RouteStep[];
  /** 降りる駅の出口・乗車位置（乗換案内の結果にあるときだけ） */
  stationExit?: string;
  boardingPosition?: string;
  /** 経路に出てくる駅名（AI の文に書かれた駅名の照合に使う） */
  stations?: string[];
  /** 経路を取得できず、直線距離からの概算で置いた */
  approximate?: boolean;
}

/** 移動を取得する。失敗しても例外にせず、概算（approximate）で返す */
export type Travel = (request: TravelRequest) => Promise<Leg>;

export interface Store {
  placeId: string;
  name: string;
  address?: string;
  location: LatLng;
  openingPeriods?: OpeningPeriod[];
  pointProgramCode?: string;
}

export interface ComposeErrand {
  id: string;
  title: string;
  kind: 'meal' | 'party' | 'other';
  /** place＝その場所へ行く／home＝自宅で迎える／stay＝直前の用事の場所にとどまる */
  at: 'place' | 'home' | 'stay';
  /** 確定した場所（at=place のとき） */
  name?: string;
  location?: LatLng;
  start: Date;
  end: Date;
  /**
   * 開始を、家を出る時刻（ComposeInput.fixedDeparture）から決める用事。start・end は仮の値で、
   * 組み立てが「開始＝到着、終了＝開始＋元の長さ」に置き直す（結果は、行動項目の時刻に出る）。1件まで
   */
  floating?: boolean;
  /** floating の用事で、end は利用者が書いた時刻（「12時まで」）。開始を置き直しても、終了は動かさない */
  fixedEnd?: boolean;
  /** fixedEnd の用事に、終了以後に着いたときの長さ（分）。無ければ 60 */
  fallbackMinutes?: number;
}

export interface ComposeStop {
  id: string;
  category: string;
  /** 置く場所：home、または用事の ID（計画に無い用事の ID は、home として扱う） */
  anchor: string;
  when: 'before' | 'after';
  /**
   * 置く用事が終わったら、すぐに寄る（「歯医者のあとドラッグストア」）。同じ外出の中に次の用事があるときだけ効く：
   * 印が無ければ、次の用事の開始から逆算した時刻（次の用事へ向かう直前）に寄る
   */
  rightAfter?: boolean;
  /** 店の候補。先頭が選んだ店で、残りは営業時間外だったときの替え */
  options: Store[];
}

export interface ComposeInput {
  now: Date;
  /** 対象日（YYYY-MM-DD、日本時間） */
  date: string;
  home: LatLng;
  mode: Mode;
  errands: ComposeErrand[];
  stops: ComposeStop[];
  /** 「いったん帰宅する」を選んだ空き（前の用事の ID。stay の用事の ID でもよい） */
  homeBetween: string[];
  /** 買い物だけのときの、出かける時刻（HH:mm） */
  shoppingTime?: string;
  /** 家を出る時刻を固定する（floating の用事が、最初の外出の最初の用事のときだけ効く） */
  fixedDeparture?: Date;
  preparationMinutes: number;
  priority: Priority;
  /** 取り直しに使える時間（ミリ秒）。この間に終わらなければ、取り直しは概算で行う */
  retryMs?: () => number;
}

export interface ComposedItem {
  slotType: SlotType;
  itemType: 'departure' | 'move' | 'stopover' | 'errand' | 'meal' | 'return';
  title: string;
  start: Date;
  end: Date;
  locationName?: string;
  location?: LatLng;
  transportMode?: Mode;
  route?: Pick<Leg, 'distanceMeters' | 'fareYen' | 'polyline' | 'steps'> & {
    durationMinutes: number;
  };
  store?: Omit<Store, 'location' | 'openingPeriods'>;
  stationExit?: string;
  boardingPosition?: string;
  description?: string;
  /** 元になった用事・立寄りの ID */
  sourceId?: string;
}

export interface Composed {
  items: ComposedItem[];
  /** 最初の出発と最後の帰宅（外出が無ければ undefined） */
  departure?: Date;
  return?: Date;
  warnings: string[];
  assumptions: string[];
  /** 計画に入れられなかった立寄り。候補が無くて外したものは、注意に入れていない（呼び出し側が入れる） */
  droppedStopIds: string[];
  /** 営業時間のために、決めた「前」から「後」に回して計画に入れた立寄り */
  laterStopIds: string[];
  stations: string[];
}

export const MODE_LABEL: Record<Mode, string> = {
  train: '電車',
  walk: '徒歩',
  bicycle: '自転車',
  car: '車',
};
/** 立寄りの滞在時間（分） */
const dwellOf = (category: string) => (category === 'restaurant' ? 60 : 30);
/** 立寄りを外せば間に合うかを見積もるときの、便を待つ分の余裕（分） */
const WAIT_MINUTES = 15;
/** 用事の開始より、どれだけ前に着くか（分） */
const marginOf = (input: ComposeInput) => (input.priority === 'on_time' ? 10 : 5);

const add = (date: Date, minutes: number) => new Date(date.getTime() + minutes * MINUTE);
const minutesBetween = (from: Date, to: Date) =>
  Math.ceil((to.getTime() - from.getTime()) / MINUTE);
const clip = (value: string, max: number) => [...value].slice(0, max).join('');
const byStart = (a: { start: Date }, b: { start: Date }) => a.start.getTime() - b.start.getTime();

/** 場所へ行く用事と、その場所でそのまま迎える用事（stay）のまとまり */
interface Visit {
  errand: ComposeErrand;
  /** まとめた用事の ID（stay を含む） */
  ids: string[];
  location: LatLng;
  /** その場所を出られる時刻 */
  end: Date;
}

interface Point {
  id: string;
  name: string;
  location: LatLng;
  /** 滞在時間（立寄りだけ） */
  dwell: number;
  stop?: ComposeStop;
  store?: Store;
}

interface Segment {
  /** 出発地と到着地（取り直しの指定に使う） */
  base: string;
  points: Point[];
  /** 時刻に合わせて探す「主な移動」の番号。それ以外は、近くの移動（徒歩など） */
  main: number;
  /**
   * 出発地の用事の終了から、順に置く立寄りの件数（points の 1〜soon 番。rightAfter の立寄り）。
   * 到着から逆算する区間（arriveBy）だけで使う。0 なら、すべて逆算
   */
  soon: number;
  arriveBy?: Date;
  departAt?: Date;
  /** 出発を departAt ちょうどに固定する（家を出る時刻の指定。乗換の発車までの待ちは、移動に含める） */
  pinned?: true;
  /** 出発地・到着地の用事（自宅なら undefined） */
  source?: Visit;
  target?: Visit;
  /** 最初の外出の最初の区間／最後の外出の最後の区間 */
  first: boolean;
  last: boolean;
}

interface Routed {
  seg: Segment;
  legs: Leg[];
  /** 移動ごとの出発・到着 */
  dep: Date[];
  arr: Date[];
  start: Date;
  end: Date;
  /**
   * 到着に間に合う、いちばん遅い出発（逆算した出発）。ふつうは start と同じ。
   * 出発地の用事の直後に寄る立寄り（soon）があるときは、start は用事の終了で、latest はそれより後になる
   * （latest が、出られる時刻より前なら、立寄りを入れると間に合わない）
   */
  latest: Date;
}

/** 取り直しのたびに変わる部分 */
interface State {
  homeBetween: Set<string>;
  dropped: Set<string>;
  /** 立寄りごとの、使う店の番号 */
  pick: Map<string, number>;
  /** 用事の前に寄れず、後に回した立寄り */
  later: Set<string>;
  /** 「出られる時刻にすぐ出る」に切り替えた区間（base） */
  hurry: Set<string>;
  notes: string[];
}

type Places = Map<string, { name: string; location: LatLng }>;

/** 外出と区間に分ける。places は、用事ごとの迎える場所 */
function outline(input: ComposeInput, state: State, shoppingStart: Date) {
  const home: Point = { id: 'home', name: '自宅', location: input.home, dwell: 0 };
  const places: Places = new Map();
  const outings: Visit[][] = [];
  let current: Visit[] = [];
  const close = () => {
    if (current.length > 0) outings.push(current);
    current = [];
  };
  // 出発から開始を決める用事は、仮の開始がほかの用事より後になっても、場所へ行く用事の中で、最初に回る用事のままにする
  // （時刻では比べない。家を出る時刻が過ぎていて「現在＋準備時間」に出るときも、先頭のまま）。
  // 家を出る時刻までに終わる、場所へ行かない用事（朝食など）だけは、その前に並べる
  // （後ろに並べると、そこで外出が区切られて、午後の用事が別の外出になってしまう）
  // 「家を出る時刻まで」は、書かれた時刻（shoppingTime）で見る。fixedDeparture は、書かれた時刻が過ぎていると
  // 「現在＋準備時間」にずれるので、それで見ると、書かれた出発より後の予定（外出先で迎える予定など）まで前に並ぶ
  // （出発を固定する条件 floatingErrand と同じ：書かれた出発までに終わる用事だけ）
  const { fixedDeparture } = input;
  const written =
    fixedDeparture && input.shoppingTime
      ? new Date(atJst(input.date, input.shoppingTime))
      : fixedDeparture;
  const rank = (e: ComposeErrand) =>
    written && e.at !== 'place' && e.end <= written ? 0 : e.floating ? 1 : 2;
  const order = (a: ComposeErrand, b: ComposeErrand) => rank(a) - rank(b) || byStart(a, b);
  for (const errand of [...input.errands].sort(order)) {
    const previous = current.at(-1);
    if (errand.at === 'place' && errand.location) {
      if (previous?.ids.some((id) => state.homeBetween.has(id))) close();
      current.push({ errand, ids: [errand.id], location: errand.location, end: errand.end });
      places.set(errand.id, { name: errand.name ?? errand.title, location: errand.location });
    } else if (errand.at === 'stay' && previous) {
      previous.ids.push(errand.id);
      if (errand.end > previous.end) previous.end = errand.end;
      places.set(errand.id, places.get(previous.errand.id) ?? home);
    } else {
      // 自宅で迎える用事（外出先の用事が前に無い stay も同じ）は、外出を区切る。
      // その前の「いったん帰宅する」は、意味が無いので消す
      previous?.ids.forEach((id) => state.homeBetween.delete(id));
      close();
      places.set(errand.id, home);
    }
  }
  close();

  const visited = new Set(outings.flat().flatMap((v) => v.ids));
  const shopping = outings.length === 0;
  /** 条件に合う立寄りを、near に近い順に並べる */
  const side = (test: (stop: ComposeStop) => boolean, near: LatLng): Point[] =>
    input.stops
      .filter((s) => !state.dropped.has(s.id) && test(s))
      .flatMap((stop) => {
        const store = stop.options[state.pick.get(stop.id) ?? 0];
        const dwell = dwellOf(stop.category);
        return store
          ? [{ id: stop.id, name: store.name, location: store.location, dwell, stop, store }]
          : [];
      })
      .sort((a, b) => distanceMeters(a.location, near) - distanceMeters(b.location, near));
  const whenOf = (stop: ComposeStop) => (state.later.has(stop.id) ? 'after' : stop.when);
  /** 置く場所が、その用事（自宅なら、自宅または計画に無い用事）か */
  const anchored = (stop: ComposeStop, visit?: Visit) =>
    visit ? visit.ids.includes(stop.anchor) : !visited.has(stop.anchor);

  const segments: Segment[] = [];
  const segment = (
    from: Visit | undefined,
    to: Visit | undefined,
    first: boolean,
    last: boolean,
  ) => {
    const base = `${from?.errand.id ?? 'home'}>${to?.errand.id ?? 'home'}`;
    const hurry = state.hurry.has(base);
    // 出発地側の立寄り（近い順）と、到着地側の立寄り（到着地に近いものを最後に）
    const nearest = hurry
      ? []
      : side(
          (s) =>
            anchored(s, from) &&
            (from ? whenOf(s) === 'after' : first && (shopping || whenOf(s) === 'before')),
          from?.location ?? input.home,
        );
    // 用事 → 次の用事の区間：「その用事のあと」と指された立寄りを先に並べ、用事の終了から順に置く
    // （用事 → 自宅の区間は、もともと用事の終了から順に置くので、並べ替えない）
    const soonOf = (p: Point) =>
      from !== undefined &&
      to !== undefined &&
      p.stop?.rightAfter === true &&
      !state.later.has(p.id);
    const near = [...nearest.filter(soonOf), ...nearest.filter((p) => !soonOf(p))];
    const soon = nearest.filter(soonOf).length;
    const far =
      hurry || shopping
        ? []
        : side(
            (s) => anchored(s, to) && (to ? whenOf(s) === 'before' : last && whenOf(s) === 'after'),
            to?.location ?? input.home,
          ).reverse();
    const point = (v?: Visit): Point =>
      v ? { id: v.errand.id, ...places.get(v.errand.id)!, dwell: 0 } : home;
    // 家を出る時刻が決まっている：自宅から最初の用事へは、逆算せず、その時刻に出る
    const pinned = !from && first && to?.errand.floating === true && input.fixedDeparture;
    const time: Pick<Segment, 'arriveBy' | 'departAt' | 'pinned'> = pinned
      ? { departAt: pinned, pinned: true }
      : hurry
        ? { departAt: from ? from.end : add(input.now, input.preparationMinutes) }
        : to
          ? { arriveBy: add(to.errand.start, -marginOf(input)) }
          : { departAt: from ? from.end : shoppingStart };
    const points = [point(from), ...near, ...far, point(to)];
    segments.push({
      base,
      points,
      // 買い物だけの外出は、すべて近くの移動
      main: shopping ? -1 : near.length,
      soon: time.arriveBy ? soon : 0,
      ...time,
      source: from,
      target: to,
      first,
      last,
    });
  };

  if (shopping && side(() => true, input.home).length > 0)
    segment(undefined, undefined, true, true);
  outings.forEach((visits, outing) => {
    const ends = [undefined, ...visits, undefined];
    visits.forEach((_, i) => segment(ends[i], ends[i + 1], outing === 0 && i === 0, false));
    segment(visits.at(-1), undefined, false, outing === outings.length - 1);
  });
  return { segments, places };
}

/**
 * 区間の移動を取得し、時刻を置く。到着の指定があれば逆算、出発の指定があれば順に計算する。
 * 逆算する区間でも、出発地の用事の直後に寄る立寄り（先頭の soon 件）は、用事の終了から順に置く
 */
async function route(seg: Segment, mode: Mode, travel: Travel): Promise<Routed> {
  const { points } = seg;
  const count = points.length - 1;
  const request = (i: number, time: Pick<TravelRequest, 'arriveBy' | 'departAt'> = {}) =>
    travel({
      from: points[i]!.location,
      to: points[i + 1]!.location,
      mode: i === seg.main || mode !== 'train' ? mode : 'walk',
      ...time,
    });
  // 近くの移動は時刻によらないので、先にまとめて取得する
  const pending = Array.from({ length: count }, (_, i) =>
    i === seg.main ? undefined : request(i),
  );
  const legs: Leg[] = [];
  const dep: Date[] = [];
  const arr: Date[] = [];
  let latest: Date | undefined;
  if (seg.arriveBy) {
    const soon = seg.source ? seg.soon : 0;
    let cursor = seg.arriveBy;
    for (let i = count - 1; i >= soon; i--) {
      const leg = (legs[i] = await (pending[i] ?? request(i, { arriveBy: cursor })));
      arr[i] = leg.arrival ?? cursor;
      dep[i] = leg.departure ?? add(arr[i]!, -leg.minutes);
      cursor = add(dep[i]!, -points[i]!.dwell);
    }
    if (soon > 0 && seg.source) {
      // cursor は、最後の「直後の立寄り」に着いていなければならない時刻。そこまでは、用事の終了から順に置く。
      // 「用事の終了」は、その場所を出られる時刻（同じ場所でそのまま迎える予定（stay）が続くなら、その終了）。
      // 指された用事の終了からにすると、立寄りのあと、続く予定のために元の場所へ戻る移動と、その時間の確認が要る
      // （区間は、出発地 → 立寄り → 到着地の一方向で組んでいる）ので、そうしていない
      // （近くの移動なので、時刻表は無い）
      const deadline = cursor;
      let clock = seg.source.end;
      for (let i = 0; i < soon; i++) {
        const leg = (legs[i] = await pending[i]!);
        dep[i] = clock;
        arr[i] = add(clock, leg.minutes);
        clock = add(arr[i]!, points[i + 1]!.dwell);
      }
      latest = new Date(deadline.getTime() - (arr[soon - 1]!.getTime() - seg.source.end.getTime()));
    }
  } else if (seg.departAt) {
    let cursor = seg.departAt;
    for (let i = 0; i < count; i++) {
      const leg = (legs[i] = await (pending[i] ?? request(i, { departAt: cursor })));
      // 出発を固定した区間の最初の移動は、便の発車時刻ではなく、指定の時刻に出る（待ちは移動に含める）
      dep[i] = seg.pinned && i === 0 ? cursor : (leg.departure ?? cursor);
      arr[i] = leg.arrival ?? add(dep[i]!, leg.minutes);
      cursor = add(arr[i]!, points[i + 1]!.dwell);
    }
  }
  return { seg, legs, dep, arr, start: dep[0]!, end: arr[count - 1]!, latest: latest ?? dep[0]! };
}

/**
 * 取得した区間を確かめる。直せる問題は、fix=true のとき state を書き換える（呼び出し側が取り直す）。
 * 直せない問題・取り直したあとも残る問題は、注意の文にして返す
 */
function review(routed: Routed[], input: ComposeInput, state: State, fix: boolean) {
  const warnings: string[] = [];
  let changed = false;
  const drop = (points: Point[], reason: string) => {
    for (const point of points.filter((p) => p.stop)) {
      state.dropped.add(point.id);
      state.notes.push(`${reason}ため、「${point.name}」への立寄りを外しました`);
      changed = true;
    }
  };

  routed.forEach((r, index) => {
    const { seg } = r;
    const next = routed[index + 1];

    // 逆算した出発が、出られる時刻（自宅なら現在、用事ならその終了）より前：立寄りを外す。
    // 主な移動だけでも（便を待つ分の余裕を見て）間に合わないなら、出られる時刻に出る経路に切り替える。
    // 取り直したあとも残れば注意
    // （用事の直後に寄る立寄りがある区間は、立寄りを入れたうえで間に合う、いちばん遅い出発で見る）
    const earliest = seg.source?.end ?? input.now;
    if (seg.arriveBy && r.latest < earliest) {
      if (fix) {
        const direct = add(seg.arriveBy, -(r.legs[seg.main]?.minutes ?? 0) - WAIT_MINUTES);
        if (seg.points.every((p) => !p.stop) || direct < earliest) state.hurry.add(seg.base);
        drop(seg.points, seg.source ? '移動の時間が足りない' : '出発までの時間が足りない');
        changed = true;
        return;
      }
      warnings.push(
        `${seg.points[0]!.name}を出る時刻（${hhmm(r.latest)}）に、約${minutesBetween(r.latest, earliest)}分間に合いません`,
      );
    }
    if (!seg.source && r.start >= input.now && r.start < add(input.now, input.preparationMinutes)) {
      warnings.push(
        `出発まで約${minutesBetween(input.now, r.start)}分です。準備の時間が足りない可能性があります`,
      );
    }
    if (seg.target && r.end > seg.target.errand.start) {
      warnings.push(
        `「${seg.target.errand.title}」に、約${minutesBetween(seg.target.errand.start, r.end)}分遅れる見込みです`,
      );
      // 遅れの波及（再計算はしない）
      // 次の区間の、実際の出発（start）と比べる。用事の直後に寄る立寄りがある区間は、用事の終了に出るので、
      // 間に合う、いちばん遅い出発（latest）と比べると、数時間あとになって、波及を見逃す
      if (next?.seg.source?.errand.id === seg.target.errand.id && r.end > next.start) {
        warnings.push('遅れにより、そのあとの予定にも影響が出る可能性があります');
      }
    }
    // 営業時間（確定した時刻で、滞在の間ずっと）：次の候補に替える。無ければ外す
    seg.points.forEach((point, i) => {
      if (!point.stop || !point.store) return;
      // 営業時間が分からない店（ほかに候補が無いときだけ入る）は確かめられない。注意は planner が出す
      if (!point.store.openingPeriods) return;
      // 逆算で置いた立寄りは「次の移動の出発 − 滞在」、順に置いた立寄り（用事の直後を含む）は、到着の時刻
      const from = seg.arriveBy && i > seg.soon ? add(r.dep[i]!, -point.dwell) : r.arr[i - 1]!;
      const open = (store: Store) => isOpenDuring(store, from, add(from, point.dwell)) === true;
      if (open(point.store)) return;
      if (!fix) {
        warnings.push(
          `「${point.name}」は、到着する時刻（${hhmm(from)}）に営業していない可能性があります`,
        );
        return;
      }
      const current = state.pick.get(point.id) ?? 0;
      let replacement = point.stop.options.findIndex((o, k) => k > current && open(o));
      if (replacement < 0 && (seg.source || seg.target) && point.stop.when === 'before') {
        // 用事の前には開いていない店：その用事の後（自宅の近くなら、帰宅の前）に開いていれば、後に回す
        const visit = seg.target?.ids.includes(point.stop.anchor) ? seg.target : undefined;
        const after = visit?.end ?? add(routed.at(-1)!.end, -point.dwell);
        replacement = point.stop.options.findIndex(
          (o) => isOpenDuring(o, after, add(after, point.dwell)) === true,
        );
        if (replacement >= 0) {
          state.later.add(point.id);
          state.notes.push(
            `「${point.stop.options[replacement]!.name}」は、用事の前には営業していないため、後に寄る計画にしました`,
          );
        }
      }
      if (replacement < 0) return drop([point], '到着する時刻に営業していない');
      state.pick.set(point.id, replacement);
      changed = true;
    });
    if (r.legs.some((leg) => leg.approximate)) {
      warnings.push(
        `${seg.points[0]!.name}から${seg.points.at(-1)!.name}までの経路を取得できませんでした（概算の時刻です）`,
      );
    }
    // 「いったん帰宅する」で、自宅にいられる時間が無い：「外で過ごす」に戻す。
    // 戻したあとの確認はできない（取り直しは1巡）ので、前後の立寄りは外す
    if (
      fix &&
      seg.source?.ids.some((id) => state.homeBetween.has(id)) &&
      !seg.target &&
      next?.seg.target &&
      !next.seg.source &&
      r.end >= next.start
    ) {
      seg.source.ids.forEach((id) => state.homeBetween.delete(id));
      state.notes.push(
        `「${seg.source.errand.title}」のあとは、帰宅する時間が取れないため、外で過ごす計画にしました`,
      );
      drop([...seg.points, ...next.seg.points], '移動の時間が足りない');
      changed = true;
    }
  });
  return { warnings, changed };
}

/** 行動項目にする */
function toItems(routed: Routed[], input: ComposeInput, places: Places): ComposedItem[] {
  const items: ComposedItem[] = input.errands.map((errand) => ({
    slotType: 'MAIN',
    itemType: errand.kind === 'meal' ? 'meal' : 'errand',
    title: clip(errand.title, 100),
    start: errand.start,
    end: errand.end,
    locationName: places.get(errand.id)?.name,
    location: places.get(errand.id)?.location,
    sourceId: errand.id,
  }));
  const atHome = (
    itemType: 'departure' | 'return',
    slotType: SlotType,
    time: Date,
    description?: string,
  ): ComposedItem => ({
    slotType,
    itemType,
    title: itemType === 'departure' ? '自宅を出発' : '帰宅',
    start: time,
    end: time,
    locationName: '自宅',
    location: input.home,
    description,
  });
  for (const r of routed) {
    const { seg, legs } = r;
    /** 買い物だけの外出（最初で最後の区間）は、最後の移動だけを復路にする */
    const slotOf = (i: number): SlotType =>
      seg.last && (!seg.first || i === legs.length - 1)
        ? 'RETURN'
        : seg.first
          ? 'OUTBOUND'
          : 'MAIN';
    if (!seg.source) {
      const prepare = `準備開始の目安 ${hhmm(add(r.start, -input.preparationMinutes))}`;
      items.push(
        atHome(
          'departure',
          seg.first ? 'DEPARTURE' : 'MAIN',
          r.start,
          seg.first ? prepare : undefined,
        ),
      );
    }
    legs.forEach((leg, i) => {
      const point = seg.points[i + 1]!;
      if (leg.minutes > 0) {
        const { distanceMeters, fareYen, polyline, steps } = leg;
        items.push({
          slotType: slotOf(i),
          itemType: 'move',
          title: `${MODE_LABEL[leg.mode]}で${clip(point.name, 80)}へ`,
          start: r.dep[i]!,
          end: r.arr[i]!,
          locationName: point.name,
          location: point.location,
          transportMode: leg.mode,
          route: { distanceMeters, durationMinutes: leg.minutes, fareYen, polyline, steps },
          stationExit: leg.stationExit,
          boardingPosition: leg.boardingPosition,
          description: leg.approximate ? '経路を取得できなかったため、概算の時刻です' : undefined,
        });
      }
      if (point.stop && point.store) {
        const { placeId, name, address, pointProgramCode } = point.store;
        items.push({
          slotType: slotOf(i),
          itemType: point.stop.category === 'restaurant' ? 'meal' : 'stopover',
          title: clip(name, 100),
          start: r.arr[i]!,
          // 用事の直後に寄った立寄りは、滞在が済んだら終わり（次の移動の出発まで、店にいるわけではない）
          end: i < seg.soon ? add(r.arr[i]!, point.dwell) : r.dep[i + 1]!,
          locationName: name,
          location: point.location,
          store: { placeId, name, address, pointProgramCode },
          sourceId: point.id,
        });
      }
    });
    if (!seg.target) items.push(atHome('return', seg.last ? 'RETURN' : 'MAIN', r.end));
  }
  // 開始の順に並べる。同じ時刻なら、帰宅 → 用事 → 出発・移動
  const rank = (item: ComposedItem) => (item.itemType === 'return' ? 0 : item.sourceId ? 1 : 2);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => byStart(a.item, b.item) || rank(a.item) - rank(b.item) || a.index - b.index)
    .map(({ item }) => item);
}

/**
 * 買い物だけの外出の出発：指定の時刻。無ければ（過ぎていれば）、今日は「現在＋準備時間」、明日は 10:00。
 * 指定の無いとき、その時刻が用事（買い物だけの計画では、すべて自宅で迎える）の最中なら、用事が終わってからにする
 * （指定の時刻は、用事と重なっていてもそのまま使い、重なりの注意を出す）
 */
export function shoppingStartOf(
  input: Pick<ComposeInput, 'now' | 'date' | 'shoppingTime' | 'preparationMinutes'> & {
    errands: readonly { start: Date; end: Date }[];
  },
): Date {
  const given = input.shoppingTime && new Date(atJst(input.date, input.shoppingTime));
  if (given && given >= input.now) return given;
  let start =
    jstDate(input.now) === input.date
      ? add(input.now, input.preparationMinutes)
      : new Date(atJst(input.date, '10:00'));
  for (const errand of [...input.errands].sort(byStart)) {
    if (errand.start <= start && start < errand.end) start = errand.end;
  }
  return start;
}

/** ms のうちに work が終わらなければ、fallback の結果を使う */
async function within<T extends object>(
  ms: number,
  work: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (ms <= 0) return fallback();
  const running = work();
  if (ms === Infinity) return running;
  // 打ち切ったあとに失敗しても、未処理の例外にしない（結果は捨てる）
  running.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return (await Promise.race([running, late])) ?? (await fallback());
  } finally {
    clearTimeout(timer);
  }
}

export async function composePlan(given: ComposeInput, travel: Travel): Promise<Composed> {
  // 出発から開始を決める用事があるときは、その用事の時刻を置き直した入力に替わる（build）
  let input = given;
  const state: State = {
    homeBetween: new Set(input.homeBetween),
    dropped: new Set(input.stops.filter((s) => s.options.length === 0).map((s) => s.id)),
    pick: new Map(),
    later: new Set(),
    hurry: new Set(),
    notes: [],
  };
  const warnings: string[] = [];

  const shoppingStart = shoppingStartOf(input);

  // 同じ移動は1回だけ取得する（取り直しで変わらなかった移動は、前の結果を使う）
  const asked = new Map<string, Promise<Leg>>();
  const got = new Map<string, Leg>();
  const once: Travel = (request) => {
    const key = JSON.stringify(request);
    const leg = asked.get(key) ?? travel(request).then((l) => (got.set(key, l), l));
    asked.set(key, leg);
    return leg;
  };
  /** 取得済みの移動はそのまま使い、残りは外部 API を呼ばずに概算で置く */
  const rough: Travel = async (request) =>
    got.get(JSON.stringify(request)) ?? travel({ ...request, offline: true });
  /**
   * 区間に分けて、すべての移動を取得する。出発を固定した区間（pinned）があれば、先にその区間だけを取得して、
   * 到着をその用事の開始に、終了を「開始＋元の長さ」に置き直してから、区間を分け直す
   * （同じ移動は once が1回しか取得しないので、外部 API の回数は増えない）。
   * 共有の変数は書き換えず、結果を返す（時間切れで概算に切り替えたとき、遅れて終わったほうの結果が混ざらない）
   */
  const build = async (base: ComposeInput, by: Travel) => {
    let current = base;
    let plan = outline(current, state, shoppingStart);
    const pinned = plan.segments.find((s) => s.pinned);
    if (pinned?.target) {
      const targetId = pinned.target.errand.id;
      const arrival = (await route(pinned, current.mode, by)).end;
      current = {
        ...base,
        errands: base.errands.map((e) =>
          e.id === targetId
            ? {
                ...e,
                start: arrival,
                // 書かれた終了は、着くのがそれより前なら動かさない。それ以外は、長さを保つ
                end: !e.fixedEnd
                  ? new Date(arrival.getTime() + (e.end.getTime() - e.start.getTime()))
                  : e.end > arrival
                    ? e.end
                    : add(arrival, e.fallbackMinutes ?? 60),
              }
            : e,
        ),
      };
      plan = outline(current, state, shoppingStart);
    }
    const routed = await Promise.all(plan.segments.map((s) => route(s, current.mode, by)));
    return { input: current, plan, routed };
  };

  let built = await build(input, once);
  let result = review(built.routed, built.input, state, true);
  if (result.changed) {
    // 取り直しは1巡だけ。残り時間のうちに終わらなければ、概算に切り替える
    // 置き直す前の入力から組み直す（書かれた終了を、1巡目の結果で上書きしない）
    built = await within(
      input.retryMs?.() ?? Infinity,
      () => build(given, once),
      () => build(given, rough),
    );
    result = review(built.routed, built.input, state, false);
  }
  input = built.input;
  const { plan, routed } = built;

  // 用事どうしの重なり（それまでで最も遅く終わる用事と比べる）
  let latest: ComposeErrand | undefined;
  for (const errand of [...input.errands].sort(byStart)) {
    if (latest && errand.start < latest.end) {
      warnings.push(`「${latest.title}」と「${errand.title}」の時間が重なっています`);
    }
    if (!latest || errand.end > latest.end) latest = errand;
  }
  // 自宅で迎える用事と、外出（出発から帰宅まで）の重なり
  let left: Date | undefined;
  for (const r of routed) {
    if (!r.seg.source) left = r.start;
    if (r.seg.target || !left) continue;
    for (const errand of input.errands) {
      if (
        plan.places.get(errand.id)?.name === '自宅' &&
        left < errand.end &&
        errand.start < r.end
      ) {
        warnings.push(`「${errand.title}」の時間に、外出が重なっています`);
      }
    }
  }

  const shoppingOnly = plan.segments.some((s) => !s.source && !s.target);
  return {
    items: toItems(routed, input, plan.places),
    departure: routed[0]?.start,
    return: routed.at(-1)?.end,
    warnings: [...new Set([...state.notes, ...warnings, ...result.warnings])],
    assumptions:
      shoppingOnly && hhmm(shoppingStart) !== input.shoppingTime
        ? [`出発を ${hhmm(shoppingStart)} と仮定しました`]
        : [],
    droppedStopIds: [...state.dropped],
    laterStopIds: [...state.later].filter((id) => !state.dropped.has(id)),
    stations: [...new Set(routed.flatMap((r) => r.legs.flatMap((leg) => leg.stations ?? [])))],
  };
}
