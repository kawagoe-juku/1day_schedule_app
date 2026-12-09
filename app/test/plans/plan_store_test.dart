import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/plans/plan_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('確認の途中の計画 ID を覚え、null で忘れる', () async {
    expect(await PlanStore.pendingPlanId(), isNull);
    await PlanStore.setPendingPlanId(12);
    expect(await PlanStore.pendingPlanId(), 12);
    await PlanStore.setPendingPlanId(null);
    expect(await PlanStore.pendingPlanId(), isNull);
  });

  test('買う品目は、新しい計画から 20 件だけ残す。読めない値は無いものとして扱う', () async {
    for (var id = 1; id <= PlanStore.maxPurchaseItemPlans + 2; id++) {
      await PlanStore.savePurchaseItems(id, [
        PlanPurchaseItemsItem(sourceId: 's1', items: ['品目$id']),
      ]);
    }
    expect(await PlanStore.purchaseItems(1), isNull);
    expect(await PlanStore.purchaseItems(2), isNull);
    final kept = (await PlanStore.purchaseItems(3))!.single;
    expect(kept.sourceId, 's1');
    expect(kept.items, ['品目3']);
    expect(await PlanStore.purchaseItems(22), isNotNull);

    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('plan.purchaseItems.5', '壊れた値');
    expect(await PlanStore.purchaseItems(5), isNull);
  });

  test('clear は、計画の覚え書きだけを消す', () async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('other', 'x');
    await PlanStore.setPendingPlanId(12);
    await PlanStore.savePurchaseItems(12, const []);

    await PlanStore.clear();
    expect(prefs.getKeys(), {'other'});
  });
}
