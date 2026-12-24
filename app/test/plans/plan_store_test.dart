import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/plans/plan_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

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

  test('ほかのタブが後から残した値も、読める・clear で消える', () async {
    // このタブが値を覚えたあとで、ほかのタブがブラウザに直接残した状態にする
    await PlanStore.setPendingPlanId(3);
    final store = SharedPreferencesStorePlatform.instance;
    await store.setValue('Int', 'flutter.home.pendingPlanId', 7);
    await store.setValue(
      'String',
      'flutter.plan.purchaseItems.7',
      '[{"sourceId":"s1","items":["パン"]}]',
    );

    expect(await PlanStore.pendingPlanId(), 7);
    expect((await PlanStore.purchaseItems(7))?.single.items, ['パン']);

    await store.setValue('String', 'flutter.plan.purchaseItems.8', '[]');
    await PlanStore.clear();
    final left = await store.getAll();
    expect(left.keys.where((key) => key.contains('plan')), isEmpty);
    expect(left.containsKey('flutter.home.pendingPlanId'), isFalse);
  });

  test('forget は、その計画の買う品目と、同じ計画の確認の途中の ID だけを消す', () async {
    await PlanStore.savePurchaseItems(12, const []);
    await PlanStore.savePurchaseItems(13, const []);
    await PlanStore.setPendingPlanId(13);

    await PlanStore.forget(12);
    expect(await PlanStore.purchaseItems(12), isNull);
    expect(await PlanStore.purchaseItems(13), isNotNull);
    expect(await PlanStore.pendingPlanId(), 13);

    await PlanStore.forget(13);
    expect(await PlanStore.purchaseItems(13), isNull);
    expect(await PlanStore.pendingPlanId(), isNull);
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
