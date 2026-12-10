import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:google_maps_flutter/google_maps_flutter.dart' as gm;

import '../api/generated/api.dart';
import '../plans/plan_map_data.dart';
import '../theme/app_theme.dart';
import 'maps_script.dart';

/// 行動計画のルート地図。移動手段ごとに色分けした線と、自宅・用事・立寄り・乗換・駅出口のピンを出す。
///
/// [googleMapsKey]（ブラウザ用の地図のキー）があれば Google の地図、無ければ・読み込めなければ、
/// 地図タイルを使わない簡易地図にする。計画が変わったら作り直すこと（`key` を変える）。
class PlanMap extends StatefulWidget {
  const PlanMap({
    super.key,
    required this.data,
    required this.height,
    this.googleMapsKey,
  });

  final PlanMapData data;
  final double height;
  final String? googleMapsKey;

  @override
  State<PlanMap> createState() => _PlanMapState();
}

class _PlanMapState extends State<PlanMap> {
  late final Future<void>? _script = switch (widget.googleMapsKey) {
    final key? => loadGoogleMapsScript(key),
    null => null,
  };

  @override
  Widget build(BuildContext context) {
    final data = widget.data;
    final bounds = data.bounds;
    if (bounds == null) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 16),
        child: Text(
          '地図に表示できる場所がありません',
          style: TextStyle(color: AppColors.textMuted),
        ),
      );
    }
    final simple = _SimplePlanMap(
      data: data,
      note: _script == null ? '簡易表示（地図キー未設定）' : '簡易表示（地図を読み込めませんでした）',
    );
    if (_script == null) return _layout(simple);
    // 読み込みの失敗・キーの認証の失敗（無効なキー・リファラーの不一致など）は、簡易地図にする
    return ValueListenableBuilder(
      valueListenable: googleMapsAuthFailed,
      builder: (context, authFailed, _) => FutureBuilder(
        future: _script,
        builder: (context, snapshot) {
          if (authFailed || snapshot.hasError) return _layout(simple);
          if (snapshot.connectionState != ConnectionState.done) {
            return _layout(
              const Center(
                child: CircularProgressIndicator(semanticsLabel: '地図を読み込み中'),
              ),
            );
          }
          return _layout(_GooglePlanMap(data: data), listPins: true);
        },
      ),
    );
  }

  /// 地図の枠と、その下の凡例。[listPins] なら、ピンの一覧も出す
  /// （Google の地図は、ピンを押すまでラベルが出ないため。簡易地図は地図の上に出ている）
  Widget _layout(Widget map, {bool listPins = false}) {
    final data = widget.data;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          label: '行動計画ルート地図',
          child: Container(
            height: widget.height,
            clipBehavior: Clip.antiAlias,
            decoration: BoxDecoration(
              color: AppColors.surfaceMuted,
              border: Border.all(color: AppColors.border),
              borderRadius: BorderRadius.circular(AppSizes.radiusSmall),
            ),
            child: map,
          ),
        ),
        const SizedBox(height: 8),
        // 凡例：この計画に出てくる移動手段だけ
        Wrap(
          spacing: 16,
          children: [
            for (final mode in data.modes)
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(width: 16, height: 4, color: transportColor(mode)),
                  const SizedBox(width: 4),
                  Text(
                    transportLabel(mode),
                    style: const TextStyle(fontSize: 13),
                  ),
                ],
              ),
          ],
        ),
        if (listPins) ...[
          const SizedBox(height: 8),
          const Text('ピン', style: TextStyle(fontWeight: FontWeight.w600)),
          for (final pin in data.pins)
            Text(
              '${pinKindLabel(pin.kind)}：${pin.label}',
              style: const TextStyle(fontSize: 13),
            ),
        ],
      ],
    );
  }
}

gm.LatLng _gm(LatLng point) =>
    gm.LatLng(point.lat.toDouble(), point.lng.toDouble());

/// Google の地図（google_maps_flutter）。線・ピンは [PlanMapData] をそのまま渡す。
class _GooglePlanMap extends StatefulWidget {
  const _GooglePlanMap({required this.data});

  final PlanMapData data;

  @override
  State<_GooglePlanMap> createState() => _GooglePlanMapState();
}

class _GooglePlanMapState extends State<_GooglePlanMap> {
  gm.GoogleMapController? _controller;
  Size? _size;

  /// ルート全体が収まる範囲にする（1点だけのときは、その点を中心にしたまま）
  void _fit() {
    final bounds = widget.data.bounds!;
    if (bounds.southwest.lat == bounds.northeast.lat &&
        bounds.southwest.lng == bounds.northeast.lng) {
      return;
    }
    _controller?.moveCamera(
      gm.CameraUpdate.newLatLngBounds(
        gm.LatLngBounds(
          southwest: _gm(bounds.southwest),
          northeast: _gm(bounds.northeast),
        ),
        40,
      ),
    );
  }

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      // 地図の大きさが変わったら（表示の切替など）、範囲を合わせ直す
      final size = constraints.biggest;
      if (_size != null && _size != size) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _fit();
        });
      }
      _size = size;
      return _buildMap();
    },
  );

  Widget _buildMap() {
    final data = widget.data;
    return gm.GoogleMap(
      initialCameraPosition: gm.CameraPosition(
        target: _gm(data.bounds!.southwest),
        zoom: 15,
      ),
      onMapCreated: (controller) {
        _controller = controller;
        _fit();
      },
      polylines: {
        for (final (index, segment) in data.segments.indexed)
          gm.Polyline(
            polylineId: gm.PolylineId('segment-$index'),
            points: [for (final point in segment.points) _gm(point)],
            color: transportColor(segment.mode),
            width: 4,
          ),
      },
      markers: {
        for (final (index, pin) in data.pins.indexed)
          gm.Marker(
            markerId: gm.MarkerId('pin-$index'),
            position: _gm(pin.position),
            infoWindow: gm.InfoWindow(
              title: pin.label,
              snippet: pinKindLabel(pin.kind),
            ),
          ),
      },
    );
  }
}

/// 地図タイルを使わない簡易地図。線とピンを、全体が収まる縮尺で描く。
class _SimplePlanMap extends StatelessWidget {
  const _SimplePlanMap({required this.data, required this.note});

  final PlanMapData data;

  /// 簡易地図にした理由
  final String note;

  @override
  Widget build(BuildContext context) {
    return Stack(
      children: [
        Positioned.fill(
          // 描いたピンの名前は読み上げに出ないので、文でも持つ
          child: Semantics(
            image: true,
            label: data.pins
                .map((pin) => '${pinKindLabel(pin.kind)}：${pin.label}')
                .join('、'),
            child: CustomPaint(painter: _MapPainter(data)),
          ),
        ),
        Positioned(
          left: 8,
          top: 4,
          child: Text(
            note,
            style: const TextStyle(color: AppColors.textMuted, fontSize: 11),
          ),
        ),
      ],
    );
  }
}

class _MapPainter extends CustomPainter {
  const _MapPainter(this.data);

  final PlanMapData data;

  static const _padding = 28.0;
  static const _pinColors = {
    PinKind.home: AppColors.primary,
    PinKind.errand: AppColors.danger,
    PinKind.stopover: Color(0xFFF9AB00),
    PinKind.transfer: Color(0xFF4285F4),
    PinKind.stationExit: Color(0xFF4285F4),
  };

  @override
  void paint(Canvas canvas, Size size) {
    final bounds = data.bounds;
    if (bounds == null) return;
    final sw = bounds.southwest;
    final ne = bounds.northeast;
    // 経度は、緯度に合わせて縮める（東京付近で、縦横の比が実際に近くなる）
    final shrink = math.cos((sw.lat + ne.lat) / 2 * math.pi / 180);
    final spanX = math.max((ne.lng - sw.lng) * shrink, 1e-6);
    final spanY = math.max((ne.lat - sw.lat).toDouble(), 1e-6);
    final scale = math.min(
      (size.width - _padding * 2) / spanX,
      (size.height - _padding * 2) / spanY,
    );
    // 範囲の中心を、枠の中心に置く（場所が1点だけのときも中央に来る）
    Offset at(LatLng point) => Offset(
      size.width / 2 + (point.lng - (sw.lng + ne.lng) / 2) * shrink * scale,
      size.height / 2 - (point.lat - (sw.lat + ne.lat) / 2) * scale,
    );

    for (final segment in data.segments) {
      final path = Path()
        ..addPolygon([for (final point in segment.points) at(point)], false);
      canvas.drawPath(
        path,
        Paint()
          ..color = transportColor(segment.mode)
          ..style = PaintingStyle.stroke
          ..strokeWidth = 4
          ..strokeCap = StrokeCap.round
          ..strokeJoin = StrokeJoin.round,
      );
    }
    for (final pin in data.pins) {
      final center = at(pin.position);
      canvas
        ..drawCircle(center, 7, Paint()..color = Colors.white)
        ..drawCircle(center, 5, Paint()..color = _pinColors[pin.kind]!);
      final label = TextPainter(
        text: TextSpan(
          text: pin.label,
          style: const TextStyle(
            color: AppColors.text,
            fontSize: 11,
            backgroundColor: Color(0xCCFFFFFF),
          ),
        ),
        textDirection: TextDirection.ltr,
        maxLines: 1,
        ellipsis: '…',
      )..layout(maxWidth: 120);
      // ラベルはピンの右に置く。枠からはみ出すときは左に置く
      final right = center.dx + 9;
      final dx = right + label.width <= size.width
          ? right
          : math.max(0.0, center.dx - 9 - label.width);
      label.paint(canvas, Offset(dx, center.dy - label.height / 2));
    }
  }

  @override
  bool shouldRepaint(_MapPainter old) => old.data != data;
}
