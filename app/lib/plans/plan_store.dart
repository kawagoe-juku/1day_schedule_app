import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../api/generated/api.dart';

/// ブラウザに残す、計画まわりの覚え書き（再読み込みしても続けられるようにする）。
/// サインアウトで、すべて消す。
abstract final class PlanStore {
  static const _pendingKey = 'home.pendingPlanId';
  static const _itemsPrefix = 'plan.purchaseItems.';

  /// 買う品目を残しておく計画の数（新しい計画から）
  static const maxPurchaseItemPlans = 20;

  /// いまブラウザに残っている内容を読み直してから返す。
  ///
  /// `SharedPreferences` はタブごとに値を覚えているので、読み直さないと、ほかのタブが後から
  /// 残した値が見えない（ログアウトで消し残す・古い値を読む）。
  static Future<SharedPreferences> _prefs() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    return prefs;
  }

  /// 確認質問の途中の計画 ID（無ければ null）
  static Future<int?> pendingPlanId() async =>
      (await _prefs()).getInt(_pendingKey);

  /// 確認質問の途中の計画 ID を覚える。null なら忘れる。
  static Future<void> setPendingPlanId(int? id) async {
    final prefs = await _prefs();
    await (id == null
        ? prefs.remove(_pendingKey)
        : prefs.setInt(_pendingKey, id));
  }

  /// 計画の買う品目（残っていない・読めないなら null）
  static Future<List<PlanPurchaseItemsItem>?> purchaseItems(int planId) async {
    final json = (await _prefs()).getString('$_itemsPrefix$planId');
    if (json == null) return null;
    try {
      return [
        for (final item in jsonDecode(json) as List<Object?>)
          PlanPurchaseItemsItem.fromJson(item! as Map<String, Object?>),
      ];
    } on Object {
      return null;
    }
  }

  /// 計画の買う品目を残す。古い計画のものは、[maxPurchaseItemPlans] 件を超えた分を消す。
  static Future<void> savePurchaseItems(
    int planId,
    List<PlanPurchaseItemsItem> items,
  ) async {
    final prefs = await _prefs();
    await prefs.setString('$_itemsPrefix$planId', jsonEncode(items));
    // 計画 ID は新しいほど大きい
    final ids = [
      for (final key in prefs.getKeys())
        if (key.startsWith(_itemsPrefix))
          ?int.tryParse(key.substring(_itemsPrefix.length)),
    ]..sort();
    for (final old in ids.reversed.skip(maxPurchaseItemPlans)) {
      await prefs.remove('$_itemsPrefix$old');
    }
  }

  /// 計画 1 件分の覚え書きを消す（計画を削除したとき）。
  /// 買う品目と、確認の途中の計画 ID（同じ計画のときだけ）。
  static Future<void> forget(int planId) async {
    final prefs = await _prefs();
    await prefs.remove('$_itemsPrefix$planId');
    if (prefs.getInt(_pendingKey) == planId) await prefs.remove(_pendingKey);
  }

  static Future<void> clear() async {
    final prefs = await _prefs();
    for (final key in prefs.getKeys().toList()) {
      if (key == _pendingKey || key.startsWith(_itemsPrefix)) {
        await prefs.remove(key);
      }
    }
  }
}
