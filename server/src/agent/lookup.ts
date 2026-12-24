/**
 * 計画生成で使う検索：場所の確定・店舗の候補・移動。
 * 外部 API（Google Maps・NAVITIME）の結果を、組み立て（compose.ts）が使う形にそろえる。
 * 駅・出口・店の名称は、外部 API の結果だけから作る。
 */
import type { PointProgramCode } from '../db/repositories/point-program-repository.js';
import {
  distanceMeters,
  isOpenAt,
  type GoogleMapsClient,
  type LatLng,
} from '../adapters/google-maps.js';
import { ExternalApiError } from '../adapters/http.js';
import type { NavitimeClient, TransitRoute } from '../adapters/navitime.js';
import {
  MODE_LABEL,
  type Leg,
  type Mode,
  type Priority,
  type RouteStep,
  type Store,
  type Travel,
} from './compose.js';
import { pointProgramOf } from './point-chains.js';
import { STORE_LABEL, STORE_TYPE, type StoreCategory } from './prompts.js';

export type Spot = Omit<Store, 'openingPeriods' | 'pointProgramCode'> & {
  /** 施設ではなく、地域（区・市・町名など）。位置は、その地域の代表点 */
  area?: true;
};

/** 地域（区・市・町名など）を表す、場所の種類 */
const AREA_TYPE = 'political';

/**
 * 場所を探す（用事の場所の確定と、場所の候補）。near に近い順ではなく、Google の順のまま返す。
 * 「新宿」のような地名だけの検索では、施設ではなく地域（「新宿区」）が返ることがある。その結果には area を付ける
 */
export async function findPlaces(
  maps: GoogleMapsClient,
  query: string,
  near: LatLng,
  limit = 5,
): Promise<Spot[]> {
  const places = await maps.searchPlaces({
    query,
    near,
    radiusMeters: 5000,
    maxResults: limit,
    fields: 'basic',
  });
  return places.flatMap(({ placeId, name, address, location, types }) =>
    location && name
      ? [
          {
            placeId,
            name,
            address,
            location,
            ...(types?.includes(AREA_TYPE) && { area: true as const }),
          },
        ]
      : [],
  );
}

// ---- 店舗の候補

/**
 * 店・飲食店を表す、場所の種類（Places API (New) の Place Types。2026-12-24 に公式の表で確認）。
 * - store（Table A「Shopping」）と food（Table B）は、店・飲食店に広く付く種類
 * - そのほか、Table A の「Shopping」「Food and Drink」の主な種類と、一覧の店の種類（STORE_TYPE）、薬局・花屋
 * - 名前が _store・_shop・_restaurant で終わる種類（book_store、gift_shop、ramen_restaurant など）
 * 地域（political・locality）、駅、施設（establishment・point_of_interest だけ）は、当てはまらない
 */
const SHOP_TYPES = new Set<string>([
  'store',
  'food',
  ...Object.values(STORE_TYPE),
  'restaurant',
  'cafe',
  'cafeteria',
  'bakery',
  'confectionery',
  'deli',
  'food_court',
  'tea_house',
  'meal_takeaway',
  'market',
  'grocery_store',
  'department_store',
  'shopping_mall',
  'pharmacy',
  'florist',
]);
const SHOP_SUFFIX = /_(?:store|shop|restaurant)$/;
/** 場所の種類に、店・飲食店の種類があるか。種類が分からない場所は、店として扱わない */
const isShop = (types: readonly string[] | undefined) =>
  types?.some((type) => SHOP_TYPES.has(type) || SHOP_SUFFIX.test(type)) ?? false;

const STORE_RADIUS_METERS = 1000;
const STORES_PER_ANCHOR = 3;

/** 立寄りを置ける場所。before・after は、その場所に寄る時刻の目安（営業時間の判定に使う） */
export interface StoreAnchor {
  /** home、または用事の ID */
  id: string;
  location: LatLng;
  before?: Date;
  after?: Date;
  /**
   * この場所を使う立寄りの ID（無ければ、すべての立寄り）。
   * 前後の指定が、最初でも最後でもない用事を指す立寄りのために、その用事の近くを探すときに使う
   */
  only?: readonly string[];
}

/** 店を探す立寄り */
export interface StoreStop {
  id: string;
  category: StoreCategory;
  chain?: string | null;
  /** 探す言葉（一覧に無い店（other）で、チェーン名が無いときに使う。「本屋」「甘いもの」） */
  word?: string;
  /**
   * 先に探す置き方（前後の指定が、用事を指している立寄り）：この置き場所（anchors）に、この向き（timing）で
   * 寄れる店があれば、その中からだけ候補を作る。ポイント優先・場所ごとの件数（3件）より先に絞るので、
   * ほかの場所にポイントの対象の店があっても、近い3件がその向きで寄れなくても、ここに寄れる店は落ちない。
   * 1件も無ければ、いままでどおり、すべての置き場所から候補を作る。
   * timing を省くと、向きは見ない（場所の指定だけがある立寄り：「家の近くの花屋」）。
   * 並びで渡すと、先頭から見て、寄れる店がある最初の置き方を使う（場所の指定 → 指す用事のすぐ前後）
   */
  prefer?: StorePrefer | readonly StorePrefer[];
}

export interface StorePrefer {
  timing?: 'before' | 'after';
  anchors: readonly string[];
}

export interface StoreCandidate {
  stopId: string;
  /** 立寄りの中での番号（c1, c2…）。AI にはこの番号で選ばせる */
  candidate: string;
  anchor: string;
  /** 選べる置き方（その時刻に営業しているもの） */
  when: ('before' | 'after')[];
  distanceMeters: number;
  store: Store;
  /** 営業時間が分からない店（営業を確かめられた店が1件も無い立寄りでだけ、候補にする） */
  hoursUnknown?: true;
}

/** 立寄りごとの、検索結果の内訳（調査用のログに出す。件数だけで、店名・検索語は入れない） */
export interface StoreSearchStats {
  /** Google が返した件数（置ける場所ごとの合計） */
  returned: number;
  /** 1km より遠い */
  far: number;
  /** 営業時間が分からない */
  noHours: number;
  /** その時刻に営業していない */
  closed: number;
  /** チェーン名を付けて探したか */
  chain: boolean;
  /** 言葉だけで探した結果のうち、店・飲食店の種類を持たない（言葉で探したときだけ付く） */
  notShop?: number;
}

export interface StoreSearchOptions {
  /** 有効にしているポイント */
  programs: readonly PointProgramCode[];
  /** ポイント優先：対象の店があれば、その中からだけ選ぶ */
  pointsFirst: boolean;
}

/**
 * 立寄りごとに、置ける場所の近く（1km 以内）の店を探す。場所ごとに近い順で3件まで。
 * only の付いた場所は、そこに書かれた立寄りでだけ探す（ほかの立寄りの検索・候補の番号は変わらない）。
 * prefer の付いた立寄りは、その置き方で寄れる店があれば、その中からだけ候補を作る（検索の回数は変わらない）。
 * その時刻に営業していない店は候補にしない。営業時間が分からない店は、営業を確かめられた店が
 * 1件も無い立寄りでだけ候補にする（hoursUnknown。計画に入れたら、注意で確認を促す）。
 * 検索に失敗した立寄りは failedStopIds に入れる（計画は、立寄りなしで続ける）
 */
export async function findStores(
  maps: GoogleMapsClient,
  stops: readonly StoreStop[],
  anchors: readonly StoreAnchor[],
  options: StoreSearchOptions,
): Promise<{
  candidates: StoreCandidate[];
  failedStopIds: string[];
  /** 立寄りの ID ごと */
  stats: Record<string, StoreSearchStats>;
}> {
  const failedStopIds: string[] = [];
  const stats: Record<string, StoreSearchStats> = {};
  const perStop = await Promise.all(
    stops.map(async (stop) => {
      // 種類の分からない買い物（other）は、チェーン名か、探す言葉（書かれた店の言葉・品目）があるときだけ探す
      const label = stop.category === 'other' ? undefined : STORE_LABEL[stop.category];
      const byWord = stop.category === 'other' && !stop.chain && !!stop.word;
      const query = [stop.chain, byWord ? stop.word : label].filter(Boolean).join(' ');
      if (!query) return [];
      // チェーン名があっても種類で絞る（同じ名前の別の業種・店ではない地点を除く）
      const includedType = STORE_TYPE[stop.category];
      const stat: StoreSearchStats = {
        returned: 0,
        far: 0,
        noHours: 0,
        closed: 0,
        chain: !!stop.chain,
      };
      stats[stop.id] = stat;
      // この立寄りを置ける場所
      const places = anchors.filter((a) => !a.only || a.only.includes(stop.id));
      const results = await Promise.allSettled(
        places.map((anchor) =>
          maps.searchPlaces({
            query,
            includedType,
            near: anchor.location,
            radiusMeters: STORE_RADIUS_METERS,
            maxResults: 10,
          }),
        ),
      );
      if (results.length > 0 && results.every((r) => r.status === 'rejected')) {
        failedStopIds.push(stop.id);
      }

      const all = results.flatMap((result, index) => {
        const anchor = places[index]!;
        if (result.status === 'rejected') return [];
        stat.returned += result.value.length;
        return result.value.flatMap((place) => {
          if (!place.location || !place.name) return [];
          // 言葉だけで探した結果は、店・飲食店の種類を持つものだけを使う（地域・駅・施設などを、店として使わない）
          if (byWord && !isShop(place.types)) {
            stat.notShop = (stat.notShop ?? 0) + 1;
            return [];
          }
          const distance = distanceMeters(anchor.location, place.location);
          if (distance > STORE_RADIUS_METERS) {
            stat.far += 1;
            return [];
          }
          const hoursUnknown = place.openingPeriods === undefined;
          // 営業時間が分からない店は、時刻のある置き方をすべて選べることにしておく
          const when = (['before', 'after'] as const).filter((w) => {
            const at = anchor[w];
            return at !== undefined && (hoursUnknown || isOpenAt(place, at) === true);
          });
          if (hoursUnknown) stat.noHours += 1;
          else if (when.length === 0) stat.closed += 1;
          // 種類で絞れない検索では、営業時間の分からない地点は使わない（店かどうかを確かめられない）
          if (when.length === 0 || (hoursUnknown && !includedType)) return [];
          const store: Store = {
            placeId: place.placeId,
            name: place.name,
            address: place.address,
            location: place.location,
            openingPeriods: place.openingPeriods,
            pointProgramCode: pointProgramOf(place.name, options.programs),
          };
          return [
            {
              anchor: anchor.id,
              when,
              distanceMeters: Math.round(distance),
              store,
              ...(hoursUnknown && { hoursUnknown }),
            },
          ];
        });
      });
      // 営業を確かめられた店があれば、それだけを使う
      const open = all.filter((c) => !c.hoursUnknown);
      const usable = open.length > 0 ? open : all;
      // 先に探す置き方（prefer）に合う店があれば、その中だけで、ポイント優先・件数の絞り込みをする
      const prefers = [stop.prefer ?? []].flat();
      const aimed =
        prefers
          .map((prefer) =>
            usable.filter(
              (c) =>
                prefer.anchors.includes(c.anchor) &&
                (!prefer.timing || c.when.includes(prefer.timing)),
            ),
          )
          .find((list) => list.length > 0) ?? [];
      const found = aimed.length > 0 ? aimed : usable;
      const targets = found.filter((c) => c.store.pointProgramCode);
      const pool = options.pointsFirst && targets.length > 0 ? targets : found;
      return places
        .flatMap((anchor) =>
          pool
            .filter((c) => c.anchor === anchor.id)
            .sort((a, b) => a.distanceMeters - b.distanceMeters)
            .slice(0, STORES_PER_ANCHOR),
        )
        .map((c, index) => ({ stopId: stop.id, candidate: `c${index + 1}`, ...c }));
    }),
  );
  return { candidates: perStop.flat(), failedStopIds, stats };
}

// ---- 移動

const WALK_KMH = { slow: 3.6, normal: 4.8, fast: 6.0 };
/** 道のりは直線より長いので、概算では直線距離を割り増す */
const DETOUR = 1.3;
/** 電車・徒歩の計画で、これより近ければ、経路を探さず徒歩の概算にする */
const NEARBY_METERS = 300;
/** 乗換の経路が取れないとき、これより近ければ徒歩の経路にする */
const WALKABLE_METERS = 1500;
const ROUGH_KMH = { train: 30, car: 30, bicycle: 12 };

/** 外部 API の失敗は「取れなかった」として扱う（プログラムの誤りは、そのまま例外にする） */
const unavailable = (error: unknown) => {
  if (error instanceof ExternalApiError) return undefined;
  throw error;
};

export interface TravelOptions {
  walkingSpeed: keyof typeof WALK_KMH;
  priority: Priority;
}

const simpleStep = (mode: Mode, minutes: number, distance?: number): RouteStep[] => [
  {
    instruction: `${MODE_LABEL[mode]}（約${minutes}分）`,
    transportMode: mode,
    durationMinutes: minutes,
    distanceMeters: distance,
  },
];

/** 電車と徒歩だけの経路か（バス・飛行機・フェリーを含む経路は使わない） */
const isRailOnly = (route: TransitRoute) =>
  route.sections.every((s) => s.kind !== 'move' || s.mode === 'walk' || s.mode.includes('train'));

function fromTransit(route: TransitRoute): Leg {
  const { sections } = route;
  const steps: RouteStep[] = sections.flatMap((section, index) => {
    if (section.kind !== 'move') return [];
    const before = sections[index - 1];
    const after = sections[index + 1];
    const station = (s: typeof before) =>
      s?.kind === 'point' && s.stationCode ? s.name : undefined;
    const train = section.mode !== 'walk';
    return [
      {
        instruction: train
          ? [section.lineName, section.direction && `${section.direction}方面`]
              .filter(Boolean)
              .join(' ')
          : '徒歩',
        transportMode: train ? ('train' as const) : ('walk' as const),
        lineName: train ? section.lineName : undefined,
        fromStation: station(before),
        toStation: station(after),
        departureTime: section.departureTime,
        arrivalTime: section.arrivalTime,
        distanceMeters: section.distanceMeters,
        durationMinutes: section.durationMinutes,
        fromLocation: before?.kind === 'point' ? before.location : undefined,
        toLocation: after?.kind === 'point' ? after.location : undefined,
      },
    ];
  });
  const stationPoints = sections.flatMap((s) => (s.kind === 'point' && s.stationCode ? [s] : []));
  const trains = sections.flatMap((s) => (s.kind === 'move' && s.mode !== 'walk' ? [s] : []));
  const distance = steps.reduce((sum, step) => sum + (step.distanceMeters ?? 0), 0);
  return {
    mode: trains.length > 0 ? 'train' : 'walk',
    minutes: route.durationMinutes,
    departure: new Date(route.departureTime),
    arrival: new Date(route.arrivalTime),
    distanceMeters: distance || undefined,
    fareYen: route.fare?.icYen,
    steps,
    stationExit: stationPoints.at(-1)?.gateway,
    boardingPosition: trains.find((t) => t.boardingPosition)?.boardingPosition,
    stations: stationPoints.map((s) => s.name),
  };
}

/**
 * 移動を取得する関数を作る。電車は NAVITIME、徒歩・自転車・車は Google を使う。
 * 経路が取れないとき・外部 API が失敗したときは、例外にせず、徒歩の経路か直線距離からの概算で返す
 */
export function createTravel(
  clients: { googleMaps?: GoogleMapsClient; navitime?: NavitimeClient },
  options: TravelOptions,
): Travel {
  const walkKmh = WALK_KMH[options.walkingSpeed];
  const rough = (mode: Mode, distance: number, approximate: boolean): Leg => {
    const kmh = mode === 'walk' ? walkKmh : ROUGH_KMH[mode];
    const minutes =
      Math.ceil((distance * DETOUR) / 1000 / (kmh / 60)) + (mode === 'train' ? 10 : 0);
    return {
      mode,
      minutes,
      distanceMeters: Math.round(distance * DETOUR),
      steps: simpleStep(mode, minutes, Math.round(distance * DETOUR)),
      approximate: approximate || undefined,
    };
  };
  const byRoad = async (
    request: { from: LatLng; to: LatLng; departAt?: Date },
    mode: Exclude<Mode, 'train'>,
  ): Promise<Leg | undefined> => {
    const route = await clients.googleMaps
      ?.computeRoute({
        origin: request.from,
        destination: request.to,
        mode,
        departureTime: request.departAt,
      })
      .catch(unavailable);
    if (!route) return undefined;
    // Google の徒歩は標準の速さなので、利用者の歩く速さに合わせる
    const scale = mode === 'walk' ? WALK_KMH.normal / walkKmh : 1;
    const minutes = Math.ceil((route.durationSeconds * scale) / 60);
    return {
      mode,
      minutes,
      distanceMeters: route.distanceMeters,
      polyline: route.polyline,
      steps: simpleStep(mode, minutes, route.distanceMeters),
    };
  };

  return async (request) => {
    const distance = distanceMeters(request.from, request.to);
    // 近ければ、経路を探さず徒歩の概算にする（車・自転車は、乗り物を置いていけないので対象外）
    const onFoot = request.mode === 'train' || request.mode === 'walk';
    if (onFoot && distance <= NEARBY_METERS) return rough('walk', distance, false);
    if (request.offline) {
      const walkable = request.mode === 'train' && distance <= WALKABLE_METERS;
      return rough(walkable ? 'walk' : request.mode, distance, true);
    }
    if (request.mode !== 'train') {
      return (await byRoad(request, request.mode)) ?? rough(request.mode, distance, true);
    }
    const routes = await clients.navitime
      ?.searchTransitRoutes({
        start: request.from,
        goal: request.to,
        arriveBy: request.arriveBy,
        departAt: request.arriveBy ? undefined : request.departAt,
        walkSpeedKmh: walkKmh,
        order: options.priority === 'save_money' ? 'fare' : 'time_optimized',
      })
      .catch(unavailable);
    const route = routes?.find(isRailOnly);
    if (route) return fromTransit(route);
    const walk = distance <= WALKABLE_METERS ? await byRoad(request, 'walk') : undefined;
    return walk ?? rough(distance <= WALKABLE_METERS ? 'walk' : 'train', distance, true);
  };
}
