import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../widgets/maps_script.dart';
import 'plan_store.dart';

/// 計画の API（生成・回答・修正・項目の削除）を待つ時間の上限（要件：15秒）。サーバは13秒で打ち切る。
const planRequestTimeout = Duration(seconds: 15);

/// 計画の API を呼び、[timeout]（既定は [planRequestTimeout]）で打ち切る（通信も取り消す）。
///
/// 通信ライブラリの待ち時間はブラウザでは接続と受信の合計で数えるので、ここで全体を計る。
Future<Plan> runPlanRequest(
  Future<Plan> Function(CancelToken token) call, {
  Duration timeout = planRequestTimeout,
}) {
  final token = CancelToken();
  return call(token).timeout(
    timeout,
    onTimeout: () {
      token.cancel();
      throw const ApiException(
        kind: ApiErrorKind.timeout,
        message: ApiException.timeoutMessage,
      );
    },
  );
}

/// 行動計画。取り直すときは `ref.invalidate(planProvider(id))`。
final planProvider = FutureProvider.autoDispose.family<Plan, int>((
  ref,
  id,
) async {
  // 再読み込みのあとは、ブラウザに残した買う品目を読み戻す
  final memory = ref.read(purchaseItemsProvider);
  if (!memory.containsKey(id)) {
    final stored = await PlanStore.purchaseItems(id);
    if (stored != null) memory.putIfAbsent(id, () => stored);
  }
  return ref.watch(apiProvider).plans.getPlan(planId: id);
});

/// 地図に使う、ブラウザ用の Google Maps のキー。未設定・取得できないときは null（簡易地図にする）。
final googleMapsKeyProvider = FutureProvider<String?>((ref) async {
  try {
    final config = await ref.watch(apiProvider).account.getAppConfig();
    final key = config.googleMapsBrowserKey ?? '';
    if (key.isEmpty) return null;
    // 地図を早く出すため、キーが取れた時点で読み込みを始める（失敗は、地図を出す側が見る）
    unawaited(loadGoogleMapsScript(key).catchError((_) {}));
    return key;
  } on Object {
    return null;
  }
});

/// 計画 ID ごとの買う品目。サーバは保存しないので、画面が持っておき、修正のときに送り返す。
/// 再読み込みしても使えるよう、ブラウザにも残す（[PlanStore]）。
final purchaseItemsProvider = Provider<Map<int, List<PlanPurchaseItemsItem>>>(
  (ref) => {},
);

/// 応答に買う品目があれば、覚えておく。
void rememberPurchaseItems(WidgetRef ref, Plan plan) {
  final items = plan.purchaseItems;
  if (items == null) return;
  ref.read(purchaseItemsProvider)[plan.id] = items;
  unawaited(PlanStore.savePurchaseItems(plan.id, items));
}

/// 日本時間の HH:mm（ブラウザの時刻帯に依存させない）。
String hhmm(DateTime time) {
  final jst = time.toUtc().add(const Duration(hours: 9));
  String two(int value) => value.toString().padLeft(2, '0');
  return '${two(jst.hour)}:${two(jst.minute)}';
}

/// 日本時間の今日（`YYYY-MM-DD`。計画の対象日と比べる）。
String jstDate(DateTime now) {
  final jst = now.toUtc().add(const Duration(hours: 9));
  String two(int value) => value.toString().padLeft(2, '0');
  return '${jst.year}-${two(jst.month)}-${two(jst.day)}';
}

/// 409 の理由（`HOME_NOT_SET`・`TOKEN_MISMATCH` など）。409 でなければ null。
String? conflictReason(ApiException failure) =>
    failure.kind == ApiErrorKind.conflict
    ? failure.fieldErrors.keys.firstOrNull
    : null;
