import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/plans/plan_map_data.dart';
import 'package:flutter_test/flutter_test.dart';

import 'plan_fixtures.dart';

const _home = {'lat': 35.64, 'lng': 139.67};
const _sangenjaya = {'lat': 35.6436, 'lng': 139.6713};
const _shibuya = {'lat': 35.658, 'lng': 139.7016};
const _tokyoStation = {'lat': 35.6812, 'lng': 139.7671};
const _meeting = {'lat': 35.682, 'lng': 139.768};
const _store = {'lat': 35.641, 'lng': 139.672};

Map<String, Object?> _step(
  String mode,
  Map<String, Object?> from,
  Map<String, Object?> to, {
  String? fromStation,
  String? toStation,
}) => {
  'instruction': mode == 'train' ? 'サンプル線' : '徒歩',
  'transportMode': mode,
  'fromStation': ?fromStation,
  'toStation': ?toStation,
  'fromLocation': from,
  'toLocation': to,
};

/// 自宅 →（電車：徒歩・2路線・徒歩）→ 待ち合わせ →（座標の無い移動）→ スーパー →（徒歩：線あり）→ 帰宅
Plan _plan() => Plan.fromJson(
  planJson(
    items: [
      itemJson(1, 'departure', '02:00', '02:00', extra: {'location': _home}),
      itemJson(
        2,
        'move',
        '02:00',
        '03:00',
        extra: {
          'transportMode': 'train',
          'stationExit': '丸の内北口',
          'route': {
            'durationMinutes': 60,
            'steps': [
              _step('walk', _home, _sangenjaya, toStation: '三軒茶屋'),
              _step(
                'train',
                _sangenjaya,
                _shibuya,
                fromStation: '三軒茶屋',
                toStation: '渋谷',
              ),
              _step(
                'train',
                _shibuya,
                _tokyoStation,
                fromStation: '渋谷',
                toStation: '東京',
              ),
              _step('walk', _tokyoStation, _meeting, fromStation: '東京'),
            ],
          },
        },
      ),
      itemJson(
        3,
        'errand',
        '04:00',
        '05:00',
        title: '待ち合わせ',
        sourceId: 'e1',
        extra: {'location': _meeting},
      ),
      itemJson(
        4,
        'move',
        '05:00',
        '06:00',
        extra: {
          'transportMode': 'train',
          'route': {
            'durationMinutes': 60,
            'steps': [
              {'instruction': '電車（約60分）', 'transportMode': 'train'},
            ],
          },
        },
      ),
      itemJson(
        5,
        'stopover',
        '06:00',
        '06:20',
        title: '買い物',
        sourceId: 's1',
        extra: {
          'location': _store,
          'store': {'placeId': 'x', 'name': 'サンプルスーパー'},
        },
      ),
      itemJson(
        6,
        'move',
        '06:20',
        '06:30',
        extra: {
          'transportMode': 'walk',
          // Google の公開例（3点）
          'route': {
            'durationMinutes': 10,
            'polyline': r'_p~iF~ps|U_ulLnnqC_mqNvxq`@',
            'steps': <Object?>[],
          },
        },
      ),
      itemJson(7, 'return', '06:30', '06:30', extra: {'location': _home}),
    ],
  ),
);

List<num> _ll(LatLng point) => [point.lat, point.lng];
List<num> _of(Map<String, Object?> json) => [
  json['lat']! as num,
  json['lng']! as num,
];

void main() {
  test('符号化ポリラインを座標に戻す（Google の公開例）', () {
    final points = decodePolyline(r'_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    expect(points.map(_ll), [
      [38.5, -120.2],
      [40.7, -120.95],
      [43.252, -126.453],
    ]);
    expect(decodePolyline(''), isEmpty);
  });

  test('線は移動手段ごとに分かれ、電車は駅を結ぶ。経路の形があればそれを使う', () {
    final data = buildPlanMapData(_plan());
    expect(data.segments.map((s) => s.mode), [
      TransportMode.walk,
      TransportMode.train,
      TransportMode.train,
      TransportMode.walk,
      TransportMode.train,
      TransportMode.walk,
    ]);
    expect(data.segments[1].points.map(_ll), [_of(_sangenjaya), _of(_shibuya)]);
    // 座標の無い移動は、前後の項目の場所を結ぶ直線
    expect(data.segments[4].points.map(_ll), [_of(_meeting), _of(_store)]);
    expect(data.segments[5].points, hasLength(3));
    expect(data.modes, [TransportMode.walk, TransportMode.train]);
  });

  test('ピンは、自宅（1つ）・用事・立寄りと、乗換駅・降りる駅の出口', () {
    final data = buildPlanMapData(_plan());
    expect(data.pins.map((p) => (p.kind, p.label)), [
      (PinKind.home, '自宅'),
      (PinKind.transfer, '乗換：渋谷'),
      (PinKind.stationExit, '東京 丸の内北口'),
      (PinKind.errand, '待ち合わせ'),
      (PinKind.stopover, 'サンプルスーパー'),
    ]);
    expect(data.pins.map((p) => _ll(p.position)), [
      _of(_home),
      _of(_shibuya),
      _of(_tokyoStation),
      _of(_meeting),
      _of(_store),
    ]);
  });

  test('表示範囲は、すべての線とピンを含む。場所が無ければ null', () {
    final bounds = buildPlanMapData(_plan()).bounds!;
    expect(_ll(bounds.southwest), [35.64, -126.453]);
    expect(_ll(bounds.northeast), [43.252, 139.768]);

    final empty = buildPlanMapData(
      Plan.fromJson(
        planJson(items: [itemJson(1, 'errand', '02:00', '03:00', title: '用事')]),
      ),
    );
    expect(empty.bounds, isNull);
    expect(empty.segments, isEmpty);
  });

  test('色と表示名は、移動手段ごとに決まっている', () {
    expect(transportColor(TransportMode.train).toARGB32(), 0xFF4285F4);
    expect(transportColor(TransportMode.walk).toARGB32(), 0xFF34A853);
    expect(TransportMode.values.map(transportLabel), ['徒歩', '自転車', '車', '電車']);
  });

  test('ピンの種類には、表示名がある', () {
    expect(PinKind.values.map(pinKindLabel), ['自宅', '用事', '立寄り', '乗換', '駅出口']);
  });
}
