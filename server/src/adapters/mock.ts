/**
 * 外部サービスのモック（MOCK_EXTERNAL=true のときだけ使う。手元で画面を一通り動かすための仮の応答）。
 * 通信はしない。本番（NODE_ENV=production）では、設定の読み込み（config.ts）が起動を止める。
 */
import type { TokenVerifier } from '../auth.js';
import type { CalendarProvider } from '../db/repositories/calendar-integration-repository.js';
import type { CalendarProviderClient } from './calendar-provider.js';
import type { CognitoUserClient } from './cognito.js';
import { distanceMeters, type GoogleMapsClient, type LatLng, type Place } from './google-maps.js';
import type { NavitimeClient, TransitSection } from './navitime.js';

const HOME: LatLng = { lat: 35.6437, lng: 139.6703 };
const STATIONS: Record<string, LatLng> = {
  東京: { lat: 35.6812, lng: 139.7671 },
  渋谷: { lat: 35.658, lng: 139.7016 },
  新宿: { lat: 35.6896, lng: 139.7006 },
  品川: { lat: 35.6285, lng: 139.7388 },
  横浜: { lat: 35.4658, lng: 139.6223 },
};
const stationNames = Object.keys(STATIONS);

const shift = ({ lat, lng }: LatLng, north: number, east: number): LatLng => ({
  lat: lat + north / 111_000,
  lng: lng + east / 91_000,
});
/** a から b へ、割合 t だけ進んだ点 */
const between = (a: LatLng, b: LatLng, t: number): LatLng => ({
  lat: a.lat + (b.lat - a.lat) * t,
  lng: a.lng + (b.lng - a.lng) * t,
});
/** 日本時間の ISO 8601（+09:00 付き） */
const iso = (date: Date) =>
  `${new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 19)}+09:00`;

/** 座標の並びを、Google の符号化ポリラインにする */
export function encodePolyline(points: LatLng[]): string {
  let out = '';
  let prev = [0, 0];
  for (const { lat, lng } of points) {
    const now = [Math.round(lat * 1e5), Math.round(lng * 1e5)];
    now.forEach((value, i) => {
      const delta = value - prev[i]!;
      let v = delta < 0 ? ~(delta << 1) : delta << 1;
      for (; v >= 0x20; v >>= 5) out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      out += String.fromCharCode(v + 63);
    });
    prev = now;
  }
  return out;
}

const KMH = { walk: 4.8, bicycle: 15, car: 30 };

export function mockGoogleMaps(): GoogleMapsClient {
  return {
    async geocode(address) {
      return { placeId: 'mock-home', formattedAddress: address, location: HOME };
    },
    async suggestAddresses(input) {
      return ['1丁目', '2丁目'].map((suffix, i) => ({
        placeId: `mock-address-${i + 1}`,
        description: `${input}${suffix}（モック）`,
      }));
    },
    async getPlace(placeId) {
      return { placeId, name: 'モックの住所', location: HOME };
    },
    async searchPlaces({ query, near = HOME, fields }) {
      if (fields === 'basic') {
        // 用事の場所：知っている駅ならその1件、ほかは近くの候補を2件
        const station = stationNames.find((name) => query.includes(name));
        if (station) {
          return [
            {
              placeId: `mock-station-${station}`,
              name: `${station}駅`,
              location: STATIONS[station],
            },
          ];
        }
        return [400, 800].map((meters, i) => ({
          placeId: `mock-place-${i + 1}`,
          name: `${query}（モック${i + 1}）`,
          address: `モック町${i + 1}丁目`,
          location: shift(near, meters, meters),
        }));
      }
      // 店：近くに2件。終日営業（昨日の0時から、終わりなし）
      const open = `${iso(new Date(Date.now() - 24 * 3600_000)).slice(0, 10)}T00:00:00+09:00`;
      return [400, 700].map((meters, i): Place => ({
        placeId: `mock-store-${query}-${near.lat.toFixed(4)}-${i + 1}`,
        name: `モック${query} ${i === 0 ? '駅前' : '本町'}店`,
        address: `モック町${i + 1}丁目`,
        location: shift(near, 0, meters),
        // 言葉で探す立寄り（一覧に無い店）は、店の種類を持つ結果だけを使う
        types: ['store'],
        openingPeriods: [{ open }],
      }));
    },
    async computeRoute({ origin, destination, mode }) {
      const distance = Math.round(distanceMeters(origin, destination) * 1.3);
      return {
        distanceMeters: distance,
        durationSeconds: Math.ceil((distance / 1000 / KMH[mode]) * 3600),
        polyline: encodePolyline([
          origin,
          shift(between(origin, destination, 0.5), 60, 0),
          destination,
        ]),
      };
    },
  };
}

/** 近くの知っている駅の名前（1.5km 以内に無ければ fallback） */
const stationNear = (point: LatLng, fallback: string) =>
  stationNames.find((name) => distanceMeters(point, STATIONS[name]!) <= 1500) ?? fallback;

export function mockNavitime(): NavitimeClient {
  return {
    /** 「徒歩 → 電車 → 乗換 → 電車 → 徒歩」の経路を1件。所要は 10 分＋1km あたり 2 分 */
    async searchTransitRoutes({ start, goal, arriveBy, departAt }) {
      if (typeof start === 'string' || typeof goal === 'string') return [];
      const distance = distanceMeters(start, goal);
      // 近い区間は経路なし（呼び出し側が徒歩の経路にする）
      if (distance <= 1500) return [];
      const total = Math.round(10 + (distance / 1000) * 2);
      const arrival = arriveBy ?? new Date((departAt ?? new Date()).getTime() + total * 60_000);
      let clock = arrival.getTime() - total * 60_000;
      const ride = Math.floor((total - 6) / 2);
      const move = (
        mode: string,
        lineName: string,
        minutes: number,
        extra = {},
      ): TransitSection => {
        const from = clock;
        clock += minutes * 60_000;
        return {
          kind: 'move',
          mode,
          lineName,
          durationMinutes: minutes,
          departureTime: iso(new Date(from)),
          arrivalTime: iso(new Date(clock)),
          ...extra,
        };
      };
      const station = (
        name: string,
        t: number,
        code: string,
        gateway?: string,
      ): TransitSection => ({
        kind: 'point',
        name,
        location: between(start, goal, t),
        stationCode: code,
        gateway,
      });
      return [
        {
          departureTime: iso(new Date(clock)),
          arrivalTime: iso(arrival),
          durationMinutes: total,
          transferCount: 1,
          walkDistanceMeters: 480,
          fare: { ticketYen: 220, icYen: 216 },
          sections: [
            { kind: 'point', name: 'start', location: start },
            move('walk', '徒歩', 3, { distanceMeters: 240 }),
            station(stationNear(start, 'モック最寄'), 0.1, 'mock-1'),
            move('local_train', 'モック線', ride, {
              direction: 'モック乗換',
              boardingPosition: '3号車付近',
            }),
            station('モック乗換', 0.5, 'mock-2'),
            move('local_train', 'モック中央線', total - 6 - ride, { direction: 'モック終点' }),
            station(stationNear(goal, 'モック到着'), 0.9, 'mock-3', '中央口'),
            move('walk', '徒歩', 3, { distanceMeters: 240 }),
            { kind: 'point', name: 'goal', location: goal },
          ],
        },
      ];
    },
    async suggestStations(word) {
      const names = stationNames.filter((name) => name.startsWith(word.replace(/駅$/, '')));
      return (names.length > 0 ? names : [word]).map((name) => ({
        stationCode: `mock-${name}`,
        stationName: name,
        address: '東京都モック区',
        location: STATIONS[name],
      }));
    },
  };
}

/** `mock-` で始まるトークンを、そのトークンを ID とする利用者として通す */
export const mockVerifier: TokenVerifier = {
  async verify(token) {
    if (!token.startsWith('mock-')) throw new Error('invalid mock token');
    return { sub: token, exp: Math.floor(Date.now() / 1000) + 3600 };
  },
};

export const mockCognito: CognitoUserClient = {
  async getEmail(userId) {
    return `${userId.replace(/^mock-/, '')}@mock.invalid`;
  },
  // モックのトークンは失効させられない（画面側がログアウトする）
  async checkToken() {},
  async globalSignOut() {},
  async deleteUser() {},
};

const HOUR = 3600_000;

/**
 * カレンダーの連携先のモック。同意画面は出さず、「連携する」を押すとすぐコールバックへ戻る。
 * 予定は、今日の2件（時刻あり・終日）と明日の1件
 */
export function mockCalendarProvider(provider: CalendarProvider): CalendarProviderClient {
  const label = provider === 'google' ? 'モック' : 'モック・Outlook';
  const tokens = {
    accessToken: 'mock-access',
    refreshToken: 'mock-refresh',
    expiresInSeconds: 3600,
  };
  return {
    scope: 'mock',
    signingKey: 'mock-signing-key',
    authorizationUrl: ({ state, redirectUri }) =>
      `${redirectUri}?${new URLSearchParams({ code: 'mock-code', state })}`,
    exchangeCode: async () => tokens,
    refresh: async () => tokens,
    async listEvents(_accessToken, from) {
      const at = (hours: number) => new Date(from.getTime() + hours * HOUR);
      return [
        {
          id: `mock-${provider}-1`,
          title: `（${label}）定例ミーティング`,
          isAllDay: false,
          start: at(10),
          end: at(11),
          location: '渋谷駅',
        },
        {
          id: `mock-${provider}-2`,
          title: `（${label}）終日の予定`,
          isAllDay: true,
          start: at(0),
          end: at(24),
        },
        {
          id: `mock-${provider}-3`,
          title: `（${label}）歯医者`,
          isAllDay: false,
          start: at(24 + 14),
          end: at(24 + 15),
        },
      ];
    },
  };
}
