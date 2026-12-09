import 'dart:ui' show Color;

import '../api/generated/api.dart';

/// 地図に引く線（移動の1区間）。色は移動手段で決める。
typedef MapSegment = ({List<LatLng> points, TransportMode mode});

enum PinKind { home, errand, stopover, transfer, stationExit }

typedef MapPin = ({LatLng position, PinKind kind, String label});

/// ピンの種類の表示名
String pinKindLabel(PinKind kind) => switch (kind) {
  PinKind.home => '自宅',
  PinKind.errand => '用事',
  PinKind.stopover => '立寄り',
  PinKind.transfer => '乗換',
  PinKind.stationExit => '駅出口',
};

/// 計画を地図に描くためのデータ。Google の地図と簡易地図で、同じものを描く。
class PlanMapData {
  const PlanMapData({required this.segments, required this.pins});

  final List<MapSegment> segments;
  final List<MapPin> pins;

  /// 線とピンの全部の点
  Iterable<LatLng> get points => [
    for (final segment in segments) ...segment.points,
    for (final pin in pins) pin.position,
  ];

  /// 全部の点が収まる範囲（点が無ければ null）
  ({LatLng southwest, LatLng northeast})? get bounds {
    final all = points.toList();
    if (all.isEmpty) return null;
    num pick(num Function(LatLng) of, num Function(num, num) choose) =>
        all.map(of).reduce(choose);
    num min(num a, num b) => a < b ? a : b;
    num max(num a, num b) => a > b ? a : b;
    return (
      southwest: LatLng(
        lat: pick((p) => p.lat, min),
        lng: pick((p) => p.lng, min),
      ),
      northeast: LatLng(
        lat: pick((p) => p.lat, max),
        lng: pick((p) => p.lng, max),
      ),
    );
  }

  /// 計画に出てくる移動手段（出てくる順）
  List<TransportMode> get modes => [
    ...{for (final segment in segments) segment.mode},
  ];
}

/// 移動手段の色（電車＝青、徒歩＝緑は画面の見本どおり）
Color transportColor(TransportMode mode) => switch (mode) {
  TransportMode.train => const Color(0xFF4285F4),
  TransportMode.walk => const Color(0xFF34A853),
  TransportMode.bicycle => const Color(0xFFF9AB00),
  TransportMode.car => const Color(0xFFEA4335),
};

String transportLabel(TransportMode mode) => switch (mode) {
  TransportMode.train => '電車',
  TransportMode.walk => '徒歩',
  TransportMode.bicycle => '自転車',
  TransportMode.car => '車',
};

/// Google の符号化ポリラインを、座標の並びに戻す。
List<LatLng> decodePolyline(String encoded) {
  final points = <LatLng>[];
  var index = 0;
  var lat = 0;
  var lng = 0;
  int next() {
    var result = 0;
    var shift = 0;
    int byte;
    do {
      byte = encoded.codeUnitAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index < encoded.length);
    // ビットの反転（~）は使わない（ブラウザでは符号なし 32 ビットになり、負の値を作れない）
    return result.isOdd ? -(result >> 1) - 1 : result >> 1;
  }

  while (index < encoded.length) {
    lat += next();
    if (index >= encoded.length) break;
    lng += next();
    points.add(LatLng(lat: lat / 1e5, lng: lng / 1e5));
  }
  return points;
}

/// 計画から、地図の線とピンを作る。
///
/// 線は移動ごと：経路の形（polyline）があればそれ、無ければ区間（steps）の始点・終点を結ぶ直線
/// （電車は駅を結ぶ）、それも無ければ前後の項目の場所を結ぶ直線。
/// ピンは、自宅・用事・立寄りと、電車の乗換駅・降りる駅の出口。
PlanMapData buildPlanMapData(Plan plan) {
  final items = [...plan.items]
    ..sort((a, b) => a.sequence.compareTo(b.sequence));
  final segments = <MapSegment>[];
  final pins = <MapPin>[];
  LatLng? last;
  for (final (index, item) in items.indexed) {
    final location = item.location;
    if (item.itemType != PlanItemType.move) {
      if (location == null) continue;
      last = location;
      final kind = switch (item.itemType) {
        PlanItemType.departure || PlanItemType.return2 => PinKind.home,
        PlanItemType.stopover => PinKind.stopover,
        _ => PinKind.errand,
      };
      // 出発と帰宅は同じ自宅なので、ピンは1つ
      final same = pins.any(
        (p) =>
            p.kind == PinKind.home &&
            p.position.lat == location.lat &&
            p.position.lng == location.lng,
      );
      if (kind == PinKind.home && same) continue;
      final label = switch (kind) {
        PinKind.home => '自宅',
        PinKind.stopover => item.store?.name ?? item.title ?? '立寄り',
        _ => item.title ?? '用事',
      };
      pins.add((position: location, kind: kind, label: label));
      continue;
    }

    final mode = item.transportMode ?? TransportMode.walk;
    final steps = [
      for (final step in item.route?.steps ?? const <RouteStep>[])
        if (step.fromLocation != null && step.toLocation != null) step,
    ];
    final polyline = item.route?.polyline;
    if (polyline != null && polyline.isNotEmpty) {
      segments.add((points: decodePolyline(polyline), mode: mode));
    } else if (steps.isNotEmpty) {
      for (final step in steps) {
        segments.add((
          points: [step.fromLocation!, step.toLocation!],
          mode: step.transportMode,
        ));
      }
    } else {
      // 座標の無い移動（概算・古い計画）は、前後の項目の場所を結ぶ
      final to = items
          .skip(index + 1)
          .map((i) => i.location)
          .nonNulls
          .firstOrNull;
      if (last != null && to != null) {
        segments.add((points: [last, to], mode: mode));
      }
    }

    final trains = [
      for (final step in steps)
        if (step.transportMode == TransportMode.train) step,
    ];
    for (final step in trains.take(trains.isEmpty ? 0 : trains.length - 1)) {
      pins.add((
        position: step.toLocation!,
        kind: PinKind.transfer,
        label: '乗換：${step.toStation ?? ''}',
      ));
    }
    final exit = item.stationExit;
    if (exit != null && trains.isNotEmpty) {
      // 出口そのものの座標は無いので、降りる駅の位置に置く
      pins.add((
        position: trains.last.toLocation!,
        kind: PinKind.stationExit,
        label: '${trains.last.toStation ?? ''} $exit'.trim(),
      ));
    }
  }
  return PlanMapData(segments: segments, pins: pins);
}
