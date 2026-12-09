import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../plans/plan_map_data.dart';
import '../plans/plan_providers.dart';
import '../routing/app_router.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/plan_map.dart';

/// 2.2.3 行動計画結果画面。
class PlanResultScreen extends ConsumerWidget {
  const PlanResultScreen({super.key, required this.planId});

  static const title = '行動計画結果';

  /// 表示する行動計画の ID
  final String planId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final id = int.tryParse(planId);
    // 地図のキーは、計画の取得と並べて先に読む（地図を早く出すため）
    final mapsKey = ref.watch(googleMapsKeyProvider);
    return AppFrame(
      title: title,
      onBack: () => context.go(AppRoutes.home),
      child: id == null
          ? const Text('計画が見つかりません')
          : AsyncValueView(
              value: ref.watch(planProvider(id)),
              onRetry: () => ref.invalidate(planProvider(id)),
              builder: (plan) => Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (mapsKey.isLoading)
                    const SizedBox(height: 240)
                  else
                    PlanMap(
                      key: ValueKey(plan.updatedAt),
                      data: buildPlanMapData(plan),
                      height: 240,
                      googleMapsKey: mapsKey.value,
                    ),
                  const SizedBox(height: 16),
                  // タイムラインは 6.3 で作る。それまでは、時刻と件名だけを並べる
                  for (final item in plan.items)
                    Text('${hhmm(item.startTime)} ${item.title ?? ''}'),
                ],
              ),
            ),
    );
  }
}
