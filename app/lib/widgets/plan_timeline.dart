import 'package:flutter/material.dart';

import '../api/generated/api.dart';
import '../plans/plan_map_data.dart';
import '../plans/plan_providers.dart';
import '../theme/app_theme.dart';

/// 行動計画のタイムライン。時刻（HH:mm）と件名を順に並べ、詳細は「詳細を展開」を押した項目だけ出す。
class PlanTimeline extends StatelessWidget {
  const PlanTimeline({
    super.key,
    required this.items,
    required this.purchaseItems,
    required this.expanded,
    required this.onToggle,
    required this.onDelete,
  });

  final List<PlanItem> items;

  /// 立寄りごとの買う品目（画面が覚えているもの）
  final List<PlanPurchaseItemsItem> purchaseItems;

  /// 詳細を開いている項目の ID
  final Set<int> expanded;
  final ValueChanged<PlanItem> onToggle;

  /// 「項目削除」を押したときの処理。null の間は押せない（送信中など）
  final ValueChanged<PlanItem>? onDelete;

  /// 件名（無ければ、種類の名前）
  static String titleOf(PlanItem item) =>
      item.title ??
      switch (item.itemType) {
        PlanItemType.departure => '出発',
        PlanItemType.move => '移動',
        PlanItemType.stopover => '立寄り',
        PlanItemType.errand => '用事',
        PlanItemType.meal => '食事',
        PlanItemType.return2 => '帰宅',
      };

  String _range(DateTime start, DateTime end) => '${hhmm(start)}–${hhmm(end)}';

  /// 詳細に出す行（あるものだけ）
  List<String> _details(PlanItem item) {
    final route = item.route;
    final mode = item.transportMode;
    final distance = route?.distanceMeters;
    final store = item.store;
    final purchases = [
      for (final purchase in purchaseItems)
        if (purchase.sourceId == item.sourceId) ...purchase.items,
    ];
    final lines = [
      ?item.description,
      if (item.locationName case final name?) '場所：$name',
      if (item.itemType == PlanItemType.move) ...[
        if (mode != null) '手段：${transportLabel(mode)}',
        if (route != null) '所要：${route.durationMinutes}分',
        if (distance != null)
          '距離：${distance >= 1000 ? '${(distance / 1000).toStringAsFixed(1)}km' : '${distance}m'}',
        if (route?.fareYen case final fare?) '運賃：$fare円',
        for (final step in route?.steps ?? const <RouteStep>[])
          [
            '・${step.instruction}',
            // 駅でない端（出発地・目的地）は書かない
            if ([step.fromStation, step.toStation].nonNulls.join(' → ')
                case final stations when stations.isNotEmpty)
              '（$stations）',
            if ((step.departureTime, step.arrivalTime) case (
              final from?,
              final to?,
            ))
              ' ${_range(from, to)}',
          ].join(),
        if (item.boardingPosition case final position?) '乗車位置：$position',
        if (item.stationExit case final exit?) '出口：$exit',
      ],
      if (store != null) ...[
        '店舗：${store.name}',
        ?store.address,
        if (store.pointProgramCode case final code?) 'ポイント：$code',
      ],
      if (purchases.isNotEmpty) '買うもの：${purchases.join('、')}',
    ];
    return lines.isEmpty
        ? ['${hhmm(item.startTime)}〜${hhmm(item.endTime)}']
        : lines;
  }

  @override
  Widget build(BuildContext context) {
    final sorted = [...items]..sort((a, b) => a.sequence.compareTo(b.sequence));
    final small = OutlinedButton.styleFrom(
      minimumSize: const Size(0, 32),
      padding: const EdgeInsets.symmetric(horizontal: 10),
      textStyle: const TextStyle(fontSize: 13),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final item in sorted)
          Padding(
            key: Key('timeline-${item.id}'),
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 52,
                  child: Text(
                    hhmm(item.startTime),
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        // 時間の幅がある用事・立寄り・食事には、終わりの時刻も出す
                        item.sourceId != null && item.startTime != item.endTime
                            ? '${titleOf(item)}（${_range(item.startTime, item.endTime)}）'
                            : titleOf(item),
                      ),
                      if (expanded.contains(item.id))
                        for (final line in _details(item))
                          Text(
                            line,
                            style: const TextStyle(
                              color: AppColors.textMuted,
                              fontSize: 13,
                            ),
                          ),
                      const SizedBox(height: 4),
                      Wrap(
                        spacing: 8,
                        children: [
                          OutlinedButton(
                            key: Key('expand-${item.id}'),
                            style: small,
                            onPressed: () => onToggle(item),
                            child: Text(
                              expanded.contains(item.id) ? '詳細を閉じる' : '詳細を展開',
                            ),
                          ),
                          // 出発・移動・帰宅は削除できない（API が断る）ので、ボタンを出さない
                          if (item.sourceId != null)
                            OutlinedButton(
                              key: Key('delete-${item.id}'),
                              style: small.copyWith(
                                foregroundColor: const WidgetStatePropertyAll(
                                  AppColors.danger,
                                ),
                                side: const WidgetStatePropertyAll(
                                  BorderSide(color: AppColors.danger),
                                ),
                              ),
                              onPressed: onDelete == null
                                  ? null
                                  : () => onDelete!(item),
                              child: const Text('項目削除'),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
