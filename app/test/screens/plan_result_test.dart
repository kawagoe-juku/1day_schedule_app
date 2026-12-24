import 'dart:async';

import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/plans/plan_providers.dart';
import 'package:ai_schedule_app/plans/plan_store.dart';
import 'package:ai_schedule_app/routing/app_router.dart';
import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:ai_schedule_app/widgets/plan_timeline.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../api/fake_http_adapter.dart';
import '../helpers.dart';
import '../plans/plan_fixtures.dart';

const _home = {'lat': 35.64, 'lng': 139.67};
const _tokyo = {'lat': 35.6812, 'lng': 139.7671};
const _path = '/agent/plans/12';

/// 出発 10:00 → 電車 → 待ち合わせ 13:00–14:00 → 徒歩 → スーパー → 帰宅（時刻は UTC で書く）
List<Map<String, Object?>> _items({bool withStop = true}) => [
  itemJson(
    1,
    'departure',
    '01:00',
    '01:00',
    title: '自宅を出発',
    extra: {'location': _home},
  ),
  itemJson(
    2,
    'move',
    '01:00',
    '01:40',
    title: '電車で東京駅へ',
    extra: {
      'transportMode': 'train',
      'stationExit': '丸の内北口',
      'boardingPosition': '3号車付近',
      'route': {
        'durationMinutes': 40,
        'distanceMeters': 12300,
        'fareYen': 216,
        'steps': [
          {
            'instruction': 'サンプル線 東京方面',
            'transportMode': 'train',
            'fromStation': '三軒茶屋',
            'toStation': '東京',
            'departureTime': '2026-11-12T01:05:00Z',
            'arrivalTime': '2026-11-12T01:35:00Z',
            'fromLocation': _home,
            'toLocation': _tokyo,
          },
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
    extra: {'location': _tokyo, 'locationName': '東京駅'},
  ),
  if (withStop) ...[
    itemJson(
      4,
      'move',
      '05:00',
      '05:10',
      title: '徒歩でサンプルスーパーへ',
      extra: {
        'transportMode': 'walk',
        'route': {'durationMinutes': 10, 'steps': <Object?>[]},
      },
    ),
    itemJson(
      5,
      'stopover',
      '05:10',
      '05:30',
      title: 'サンプルスーパー',
      sourceId: 's1',
      extra: {
        'location': _home,
        'store': {'placeId': 'x', 'name': 'サンプルスーパー', 'address': '東京都世田谷区1-1'},
      },
    ),
  ],
  itemJson(
    6,
    'return',
    '06:00',
    '06:00',
    title: '帰宅',
    extra: {'location': _home},
  ),
];

Map<String, Object?> _plan({
  bool withStop = true,
  List<String> assumptions = const [],
  List<String> warnings = const [],
  int used = 3,
}) => planJson(
  items: _items(withStop: withStop),
  assumptions: assumptions,
  warnings: warnings,
  used: used,
);

/// 結果画面を直接開く。[handler] が null を返した要求には、[plan]（既定は完成した計画）を返す。
Future<TestEnvironment> _pump(
  WidgetTester tester, {
  Map<String, Object?>? plan,
  FutureOr<ResponseBody>? Function(RequestOptions request)? handler,
  String location = '/plans/12',
  double width = 390,
}) {
  final env = TestEnvironment()..addUser(signedIn: true);
  env.planHandler = (r) => handler?.call(r) ?? planResponse(r, plan ?? _plan());
  return pumpApp(tester, env: env, initialLocation: location, width: width);
}

Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

Future<void> _revise(WidgetTester tester, String text) async {
  await tester.ensureVisible(find.byKey(const Key('revise-input')));
  await enter(tester, 'revise-input', text);
  await _tap(tester, 'revise-submit');
}

List<RequestOptions> _sent(TestEnvironment env) => [
  for (final request in env.planRequests)
    if (request.method != 'GET') request,
];

/// タイムラインの行の文字（上から順）
List<String> _times(WidgetTester tester) => [
  for (final id in [1, 2, 3, 4, 5, 6])
    tester
        .widget<Text>(
          find
              .descendant(
                of: find.byKey(Key('timeline-$id')),
                matching: find.byType(Text),
              )
              .first,
        )
        .data!,
];

void main() {
  testWidgets('URL を直接開くと、地図とタイムラインが出る。時刻は日本時間の HH:mm で順に並ぶ', (tester) async {
    final env = await _pump(tester);

    expectScreen('行動計画');
    expect(env.planRequests.single.uri.path, _path);
    expect(find.bySemanticsLabel(RegExp('行動計画ルート地図')), findsOneWidget);
    // 地図のキーが無いので簡易地図。凡例は、計画に出てくる移動手段だけ
    expect(find.text('簡易表示（地図キー未設定）'), findsOneWidget);
    expect(find.text('電車'), findsOneWidget);
    expect(find.text('徒歩'), findsOneWidget);
    expect(find.text('自転車'), findsNothing);

    expect(find.text('11月12日　出発 10:00 → 帰宅 15:00'), findsOneWidget);
    expect(_times(tester), [
      '10:00',
      '10:00',
      '13:00',
      '14:00',
      '14:10',
      '15:00',
    ]);
    expect(find.text('待ち合わせ（13:00–14:00）'), findsOneWidget);
    expect(find.text('本日の生成回数 3/20'), findsOneWidget);
  });

  testWidgets('詳細は既定で閉じていて、展開すると経路・所要・乗車位置・出口が出る。もう一度で閉じる', (tester) async {
    await _pump(tester);

    expect(find.textContaining('乗車位置'), findsNothing);
    expect(find.text('詳細を閉じる'), findsNothing);

    await _tap(tester, 'expand-2');
    for (final line in [
      '手段：電車',
      '所要：40分',
      '距離：12.3km',
      '運賃：216円',
      '・サンプル線 東京方面（三軒茶屋 → 東京） 10:05–10:35',
      '乗車位置：3号車付近',
      '出口：丸の内北口',
    ]) {
      expect(find.text(line), findsOneWidget);
    }
    await _tap(tester, 'expand-2');
    expect(find.textContaining('乗車位置'), findsNothing);

    await _tap(tester, 'expand-3');
    expect(find.text('場所：東京駅'), findsOneWidget);
    await _tap(tester, 'expand-1');
    expect(find.text('10:00〜10:00'), findsOneWidget);
  });

  testWidgets('項目削除は、用事・立寄りにだけ出る。確認で「いいえ」なら何もしない', (tester) async {
    final env = await _pump(tester);

    expect(find.text('項目削除'), findsNWidgets(2));
    expect(find.byKey(const Key('delete-3')), findsOneWidget);
    expect(find.byKey(const Key('delete-5')), findsOneWidget);

    await _tap(tester, 'delete-5');
    expect(find.text('「サンプルスーパー」を削除しますか？ 前後の移動を作り直します'), findsOneWidget);
    await tester.tap(find.text('いいえ'));
    await tester.pumpAndSettle();
    expect(_sent(env), isEmpty);
    expect(find.byKey(const Key('delete-5')), findsOneWidget);
  });

  testWidgets('項目削除で「はい」を選ぶと DELETE を呼び、応答の計画で描き直す', (tester) async {
    final env = await _pump(
      tester,
      handler: (r) =>
          r.method == 'DELETE' ? planResponse(r, _plan(withStop: false)) : null,
    );

    await _tap(tester, 'expand-5');
    await _tap(tester, 'delete-5');
    await tester.tap(find.text('はい'));
    await tester.pumpAndSettle();
    final request = _sent(env).single;
    expect((request.method, request.uri.path), ('DELETE', '$_path/items/5'));
    expect(find.text('項目を削除しました'), findsOneWidget);
    expect(find.byKey(const Key('timeline-5')), findsNothing);
    expect(find.text('徒歩'), findsNothing);
    expect(find.text('詳細を閉じる'), findsNothing);
  });

  testWidgets('修正は、指示と画面が持つ品目を送り、応答の計画で描き直す。修正欄は500文字まで', (tester) async {
    final env = await _pump(
      tester,
      handler: (r) => r.method == 'POST'
          ? planResponse(
              r,
              _plan(
                withStop: false,
                used: 4,
                warnings: ['対象日は変更できません。日付はそのままで作り直しました'],
              ),
            )
          : null,
    );
    containerOf(tester).read(purchaseItemsProvider)[12] = [
      const PlanPurchaseItemsItem(sourceId: 's1', items: ['パン', '牛乳']),
    ];

    await _tap(tester, 'revise-submit');
    expect(find.text('修正内容を入力してください'), findsOneWidget);
    expect(_sent(env), isEmpty);
    await enter(tester, 'revise-input', 'あ' * 501);
    final field = tester.widget<TextField>(
      find.byKey(const Key('revise-input')),
    );
    expect(field.controller!.text.length, 500);

    await _revise(tester, 'スーパーはやめる');
    final request = _sent(env).single;
    expect(request.uri.path, '$_path/revise');
    expect(bodyOf(request), {
      'instruction': 'スーパーはやめる',
      'purchaseItems': [
        {
          'sourceId': 's1',
          'items': ['パン', '牛乳'],
        },
      ],
    });
    expect(find.text('計画を修正しました'), findsOneWidget);
    expect(find.byKey(const Key('timeline-5')), findsNothing);
    expect(find.text('本日の生成回数 4/20'), findsOneWidget);
    expect(find.text('注意'), findsOneWidget);
    expect(find.textContaining('対象日は変更できません'), findsOneWidget);
    expect(field.controller!.text, isEmpty);
  });

  testWidgets('展開した立寄りに、店舗と買うものが出る。仮定した内容を明示する', (tester) async {
    final env = TestEnvironment()..addUser(signedIn: true);
    env.planHandler = (r) =>
        planResponse(r, _plan(assumptions: ['「待ち合わせ」の所要時間を 60 分と仮定しました']));
    await pumpApp(tester, env: env);
    containerOf(tester).read(purchaseItemsProvider)[12] = [
      const PlanPurchaseItemsItem(sourceId: 's1', items: ['カレーの食材']),
    ];
    containerOf(tester).read(routerProvider).go('/plans/12');
    await tester.pumpAndSettle();

    expect(find.text('仮定した内容'), findsOneWidget);
    expect(find.text('・「待ち合わせ」の所要時間を 60 分と仮定しました'), findsOneWidget);
    expect(find.text('注意'), findsNothing);
    await _tap(tester, 'expand-5');
    expect(find.text('店舗：サンプルスーパー'), findsOneWidget);
    expect(find.text('東京都世田谷区1-1'), findsOneWidget);
    expect(find.text('買うもの：カレーの食材'), findsOneWidget);
  });

  testWidgets('残り時間と延期／再計画は、準備中として出すだけ（押せない）', (tester) async {
    final env = await _pump(tester);

    expect(find.text('残り時間: --:--（準備中）'), findsOneWidget);
    final postpone = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, '延期／再計画（準備中）'),
    );
    expect(postpone.onPressed, isNull);
    expect(_sent(env), isEmpty);
  });

  testWidgets('戻るでホームへ戻る', (tester) async {
    await _pump(tester);

    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();
    expectScreen('ホーム');
  });

  testWidgets('取得に失敗したら、領域内にエラーと再試行を出す', (tester) async {
    var failing = true;
    await _pump(
      tester,
      handler: (r) =>
          failing ? errorResponse(500, 'INTERNAL_ERROR', 'エラーが発生しました') : null,
    );

    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    failing = false;
    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(find.text('タイムライン'), findsOneWidget);
  });

  testWidgets('計画が無い・ID が数字でないときは、見つからない旨とホームへのボタンを出す', (tester) async {
    await _pump(
      tester,
      handler: (r) => errorResponse(404, 'NOT_FOUND', '対象が見つかりません'),
    );
    expect(find.text('計画が見つかりません'), findsOneWidget);
    expect(find.text(LoadErrorView.retryLabel), findsNothing);
    await tester.tap(find.widgetWithText(FilledButton, 'ホームへ'));
    await tester.pumpAndSettle();
    expectScreen('ホーム');
  });

  testWidgets('数字でない ID では、取得せずに見つからない旨を出す', (tester) async {
    final env = await _pump(tester, location: '/plans/sample');
    expect(find.text('計画が見つかりません'), findsOneWidget);
    expect(env.planRequests, isEmpty);
  });

  testWidgets('確認の途中・作れなかった計画は、案内だけを出す', (tester) async {
    await _pump(
      tester,
      plan: planJson(status: 'clarifying', clarification: clarificationJson()),
    );
    expect(find.text('この計画は確認の途中です。ホームで続きの確認に答えてください'), findsOneWidget);
    expect(find.byKey(const Key('revise-input')), findsNothing);

    // ホームへ進むと、その計画の確認カードが出る
    await tester.tap(find.text('ホームへ'));
    await tester.pumpAndSettle();
    expectScreen('ホーム');
    expect(find.text('「打ち合わせ」について、開始の時刻を教えてください'), findsOneWidget);
    expect(await PlanStore.pendingPlanId(), 12);
  });

  testWidgets('確認の途中のまま対象日を過ぎた計画は、続きへ案内しない', (tester) async {
    await _pump(
      tester,
      plan: {
        ...planJson(status: 'clarifying', clarification: clarificationJson()),
        'targetDate': '2026-11-10',
      },
    );
    expect(find.textContaining('対象日を過ぎました'), findsOneWidget);
    await tester.tap(find.text('ホームへ'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('home-input')), findsOneWidget);
    expect(await PlanStore.pendingPlanId(), isNull);
  });

  testWidgets('再読み込みのあとも、ブラウザに残した買う品目を出し、修正のときに送る', (tester) async {
    final env = TestEnvironment()..addUser(signedIn: true);
    env.stored['plan.purchaseItems.12'] =
        '[{"sourceId":"s1","items":["カレーの食材"]}]';
    env.planHandler = (r) => planResponse(r, _plan());
    await pumpApp(tester, env: env, initialLocation: '/plans/12');

    await _tap(tester, 'expand-5');
    expect(find.text('買うもの：カレーの食材'), findsOneWidget);
    await _revise(tester, 'パンも買う');
    expect(bodyOf(_sent(env).single)['purchaseItems'], [
      {
        'sourceId': 's1',
        'items': ['カレーの食材'],
      },
    ]);
  });

  testWidgets('作れなかった計画は、理由を出す', (tester) async {
    await _pump(
      tester,
      plan: planJson(status: 'error', warnings: ['計画に入れられる用事がありません']),
    );
    expect(find.text('計画を作れませんでした'), findsOneWidget);
    expect(find.text('・計画に入れられる用事がありません'), findsOneWidget);
  });

  group('修正・削除の失敗', () {
    ResponseBody conflict(String reason, String message) =>
        errorResponse(409, 'CONFLICT', '現在の状態では実行できません', {reason: message});

    testWidgets('入力の誤り（400）と上限（429）は、修正欄の下にサーバの文を出す。計画は変えない', (tester) async {
      var status = 400;
      await _pump(
        tester,
        handler: (r) => r.method != 'POST'
            ? null
            : status == 400
            ? errorResponse(400, 'VALIDATION_ERROR', '入力内容を確認してください', {
                'instruction': '用事か立寄りを1件以上残してください',
              })
            : errorResponse(429, 'RATE_LIMITED', '短い時間に操作が続いています'),
      );

      await _revise(tester, '全部やめる');
      expect(find.text('用事か立寄りを1件以上残してください'), findsOneWidget);
      expect(find.byKey(const Key('timeline-5')), findsOneWidget);
      // 入力は残す
      expect(find.text('全部やめる'), findsOneWidget);

      status = 429;
      await _tap(tester, 'revise-submit');
      expect(find.text('短い時間に操作が続いています'), findsOneWidget);
      expect(find.text(LoadErrorView.retryLabel), findsNothing);
    });

    testWidgets('そのほかの 409（自宅が未設定など）は、修正欄の下にサーバの文を出し、取り直さない', (tester) async {
      final env = await _pump(
        tester,
        handler: (r) => r.method == 'POST'
            ? conflict('HOME_NOT_SET', '自宅の住所を設定してください')
            : null,
      );

      await _revise(tester, '14時に変更');
      expect(find.text('自宅の住所を設定してください'), findsOneWidget);
      expect(find.textContaining('計画が更新されていました'), findsNothing);
      expect(env.planRequests.where((r) => r.method == 'GET'), hasLength(1));
    });

    testWidgets('削除できない項目（409 NOT_DELETABLE）は、サーバの文を知らせる', (tester) async {
      await _pump(
        tester,
        handler: (r) => r.method == 'DELETE'
            ? conflict('NOT_DELETABLE', '用事か立寄りを1件以上残してください')
            : null,
      );

      await _tap(tester, 'delete-3');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expect(find.text('用事か立寄りを1件以上残してください'), findsOneWidget);
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);
    });

    testWidgets('対象日を過ぎた計画（409 PLAN_EXPIRED）は、以後の修正・削除を止める', (tester) async {
      await _pump(
        tester,
        handler: (r) => r.method == 'POST'
            ? conflict('PLAN_EXPIRED', '対象日を過ぎた計画です。新しく作り直してください')
            : null,
      );

      await _revise(tester, '14時に変更');
      expect(find.text('対象日を過ぎた計画です。新しく作り直してください'), findsOneWidget);
      final submit = tester.widget<FilledButton>(
        find.byKey(const Key('revise-submit')),
      );
      expect(submit.onPressed, isNull);
      final delete = tester.widget<OutlinedButton>(
        find.byKey(const Key('delete-3')),
      );
      expect(delete.onPressed, isNull);
      await tapButton(tester, 'ホームへ');
      expectScreen('ホーム');
    });

    testWidgets('ほかで変わった計画（409 CONCURRENT_UPDATE）・無くなった項目（404）は、取り直す', (
      tester,
    ) async {
      var changed = false;
      final env = await _pump(
        tester,
        handler: (r) {
          if (r.method == 'POST') {
            changed = true;
            return conflict('CONCURRENT_UPDATE', '計画が更新されています');
          }
          if (r.method == 'DELETE') {
            return errorResponse(404, 'NOT_FOUND', '対象が見つかりません');
          }
          return changed ? planResponse(r, _plan(withStop: false)) : null;
        },
      );

      await _revise(tester, '14時に変更');
      expect(find.text('計画が更新されていました。最新の内容を表示します'), findsOneWidget);
      expect(env.planRequests.last.method, 'GET');
      expect(find.byKey(const Key('timeline-5')), findsNothing);

      await _tap(tester, 'delete-3');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expect(env.planRequests.last.method, 'GET');
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);
    });

    testWidgets('外部サービスの失敗（502）は修正欄の下に出し、再試行で同じ修正を送り直す', (tester) async {
      var failing = true;
      final env = await _pump(
        tester,
        handler: (r) => r.method != 'POST'
            ? null
            : failing
            ? errorResponse(502, 'EXTERNAL_SERVICE_ERROR', '外部サービスの呼び出しに失敗しました')
            : planResponse(r, _plan(withStop: false)),
      );

      await _revise(tester, 'スーパーはやめる');
      expect(find.text('外部サービスの呼び出しに失敗しました'), findsOneWidget);
      expect(find.byKey(const Key('timeline-5')), findsOneWidget);

      failing = false;
      await tester.ensureVisible(find.text(LoadErrorView.retryLabel));
      await tester.tap(find.text(LoadErrorView.retryLabel));
      await tester.pumpAndSettle();
      expect(_sent(env), hasLength(2));
      expect(bodyOf(_sent(env)[1]), bodyOf(_sent(env)[0]));
      expect(find.byKey(const Key('timeline-5')), findsNothing);
    });
  });

  group('計画の削除', () {
    bool isPlanDelete(RequestOptions r) =>
        r.method == 'DELETE' && r.uri.path == _path;

    testWidgets('確認で「いいえ」なら送らない', (tester) async {
      final env = await _pump(tester);

      await _tap(tester, 'plan-delete');
      expect(find.text('この計画を削除しますか？ 削除すると元に戻せません'), findsOneWidget);
      await tester.tap(find.text('いいえ'));
      await tester.pumpAndSettle();
      expect(_sent(env), isEmpty);
      expectScreen('行動計画');
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);
    });

    testWidgets('「はい」で DELETE を呼び、ホームへ移って知らせを出す。覚え書きを消し、計画を取り直さない', (
      tester,
    ) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.stored['plan.purchaseItems.12'] =
          '[{"sourceId":"s1","items":["パン"]}]';
      env.stored['plan.purchaseItems.13'] = '[]';
      env.stored['home.pendingPlanId'] = 12;
      env.planHandler = (r) => isPlanDelete(r)
          ? ResponseBody.fromString('', 204)
          : planResponse(r, _plan());
      await pumpApp(tester, env: env, initialLocation: '/plans/12');

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      final request = _sent(env).single;
      expect((request.method, request.uri.path), ('DELETE', _path));
      expectScreen('ホーム');
      expect(find.text('計画を削除しました'), findsOneWidget);
      expect(await PlanStore.purchaseItems(12), isNull);
      expect(await PlanStore.purchaseItems(13), isNotNull);
      expect(await PlanStore.pendingPlanId(), isNull);
      // 消した計画を取り直さない（「計画が見つかりません」を出さない）
      expect(env.planRequests.last.method, 'DELETE');
    });

    testWidgets('すでに消えている計画（削除が 404 で、取り直しても 404）は、成功と同じに扱う', (tester) async {
      var deleted = false;
      final env = await _pump(
        tester,
        handler: (r) {
          if (isPlanDelete(r)) deleted = true;
          return deleted ? errorResponse(404, 'NOT_FOUND', '対象が見つかりません') : null;
        },
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      // 削除のあと、計画を 1 回取り直して確かめる
      expect(
        [for (final r in env.planRequests.skip(1)) r.method],
        ['DELETE', 'GET'],
      );
      expectScreen('ホーム');
      expect(find.text('計画を削除しました'), findsOneWidget);
    });

    testWidgets('削除がサーバの 404 でも、計画が残っていれば、失敗として出す（「削除しました」と出さない）', (
      tester,
    ) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.stored['plan.purchaseItems.12'] =
          '[{"sourceId":"s1","items":["パン"]}]';
      // 削除のルートが無い古いサーバ（計画は残っている）
      env.planHandler = (r) => isPlanDelete(r)
          ? errorResponse(404, 'NOT_FOUND', '対象が見つかりません')
          : planResponse(r, _plan());
      await pumpApp(tester, env: env, initialLocation: '/plans/12');

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expectScreen('行動計画');
      expect(find.text('計画を削除しました'), findsNothing);
      expect(
        find.text('計画を削除できませんでした。計画が残っています。時間をおいて、もう一度お試しください'),
        findsOneWidget,
      );
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);
      expect(await PlanStore.purchaseItems(12), isNotNull);
    });

    // 途中の経路（ALB の固定応答・CloudFront）の応答。サーバのエラーと違い、requestId が無い
    final routeResponses = <String, ResponseBody Function()>{
      'ALB の固定応答の 404': () => FakeHttpAdapter.jsonResponse(404, {
        'error': {'code': 'NOT_FOUND', 'message': 'Not found'},
      }),
      '本文の無い 404': () => ResponseBody.fromString('', 404),
      '本文の無い 403': () => ResponseBody.fromString('', 403),
    };
    for (final MapEntry(key: name, value: response) in routeResponses.entries) {
      testWidgets('削除も取り直しも、サーバに届かない応答（$name）なら、失敗として出す。覚え書きは残す', (
        tester,
      ) async {
        var sent = false;
        final env = TestEnvironment()..addUser(signedIn: true);
        env.stored['plan.purchaseItems.12'] =
            '[{"sourceId":"s1","items":["パン"]}]';
        env.planHandler = (r) {
          if (isPlanDelete(r)) sent = true;
          return sent ? response() : planResponse(r, _plan());
        };
        await pumpApp(tester, env: env, initialLocation: '/plans/12');

        await _tap(tester, 'plan-delete');
        await tester.tap(find.text('はい'));
        await tester.pumpAndSettle();
        expectScreen('行動計画');
        expect(find.text('計画を削除しました'), findsNothing);
        expect(find.textContaining('計画を削除できませんでした。'), findsOneWidget);
        expect(find.byKey(const Key('timeline-3')), findsOneWidget);
        expect(await PlanStore.purchaseItems(12), isNotNull);
      });
    }

    testWidgets('削除はサーバの 404、取り直しが経路の 404 なら、失敗として出す', (tester) async {
      var sent = false;
      await _pump(
        tester,
        handler: (r) {
          if (isPlanDelete(r)) {
            sent = true;
            return errorResponse(404, 'NOT_FOUND', '対象が見つかりません');
          }
          return sent ? routeResponses.values.first() : null;
        },
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expectScreen('行動計画');
      expect(find.text('計画を削除しました'), findsNothing);
      expect(find.textContaining('計画を削除できませんでした。'), findsOneWidget);
    });

    testWidgets('削除が 404 で、取り直しが失敗したときも、失敗として出す', (tester) async {
      var deleted = false;
      await _pump(
        tester,
        handler: (r) {
          if (isPlanDelete(r)) {
            deleted = true;
            return errorResponse(404, 'NOT_FOUND', '対象が見つかりません');
          }
          return deleted
              ? errorResponse(500, 'INTERNAL_ERROR', 'サーバでエラーが発生しました')
              : null;
        },
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expectScreen('行動計画');
      expect(find.text('計画を削除しました'), findsNothing);
      expect(find.textContaining('計画を削除できませんでした。'), findsOneWidget);
    });

    testWidgets('送信中に画面を離れても、覚え書きは消す。ホームへの移動と知らせは出さない', (tester) async {
      final response = Completer<ResponseBody>();
      final env = TestEnvironment()..addUser(signedIn: true);
      env.stored['plan.purchaseItems.12'] =
          '[{"sourceId":"s1","items":["パン"]}]';
      env.planHandler = (r) =>
          isPlanDelete(r) ? response.future : planResponse(r, _plan());
      await pumpApp(tester, env: env, initialLocation: '/plans/12');

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pump();
      // 応答の前に、設定の画面へ移る
      containerOf(tester).read(routerProvider).go(AppRoutes.settings);
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('plan-delete')), findsNothing);

      response.complete(ResponseBody.fromString('', 204));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      expect(await PlanStore.purchaseItems(12), isNull);
      expect(find.byKey(const Key('plan-delete')), findsNothing);
      expect(find.text('計画を削除しました'), findsNothing);
    });

    testWidgets('送信中に画面を離れて同じ計画を開き直していたら、削除のあとに取り直す（消した計画を残さない）', (
      tester,
    ) async {
      final response = Completer<ResponseBody>();
      var deleted = false;
      final env = await _pump(
        tester,
        handler: (r) {
          if (isPlanDelete(r)) return response.future;
          return deleted ? errorResponse(404, 'NOT_FOUND', '対象が見つかりません') : null;
        },
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pump();
      // 応答の前に別の画面へ移り、同じ計画を開き直す（まだある計画が出る）
      final router = containerOf(tester).read(routerProvider);
      router.go(AppRoutes.settings);
      await tester.pumpAndSettle();
      router.go('/plans/12');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);

      deleted = true;
      response.complete(ResponseBody.fromString('', 204));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      expect(env.planRequests.last.method, 'GET');
      expect(find.byKey(const Key('timeline-3')), findsNothing);
      expect(find.text('計画が見つかりません'), findsOneWidget);
    });

    testWidgets('削除のあと、同じ URL に戻ると「計画が見つかりません」が出る（古い計画は出さない）', (tester) async {
      var deleted = false;
      await _pump(
        tester,
        handler: (r) {
          if (isPlanDelete(r)) {
            deleted = true;
            return ResponseBody.fromString('', 204);
          }
          return deleted ? errorResponse(404, 'NOT_FOUND', '対象が見つかりません') : null;
        },
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expectScreen('ホーム');

      containerOf(tester).read(routerProvider).go('/plans/12');
      await tester.pumpAndSettle();
      expect(find.text('計画が見つかりません'), findsOneWidget);
      expect(find.byKey(const Key('timeline-3')), findsNothing);
      expect(find.byKey(const Key('plan-delete')), findsNothing);
    });

    testWidgets('失敗したら、計画はそのまま。エラーを出し、再試行で送り直せる', (tester) async {
      var failing = true;
      final env = await _pump(
        tester,
        handler: (r) => !isPlanDelete(r)
            ? null
            : failing
            ? errorResponse(500, 'INTERNAL_ERROR', 'サーバでエラーが発生しました')
            : ResponseBody.fromString('', 204),
      );

      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expectScreen('行動計画');
      expect(find.byKey(const Key('timeline-3')), findsOneWidget);
      expect(find.text(LoadErrorView.retryLabel), findsOneWidget);
      // 再試行が何をやり直すのかが分かるよう、削除の失敗であることを添える
      expect(find.text('計画を削除できませんでした。サーバでエラーが発生しました'), findsOneWidget);
      expect(find.text('計画を削除しました'), findsNothing);

      failing = false;
      await tester.ensureVisible(find.text(LoadErrorView.retryLabel));
      await tester.tap(find.text(LoadErrorView.retryLabel));
      await tester.pumpAndSettle();
      expect(_sent(env), hasLength(2));
      expectScreen('ホーム');
      expect(find.text('計画を削除しました'), findsOneWidget);
    });

    testWidgets('対象日を過ぎた計画でも、削除は押せる', (tester) async {
      final env = await _pump(
        tester,
        handler: (r) => r.method == 'POST'
            ? errorResponse(409, 'CONFLICT', '現在の状態では実行できません', {
                'PLAN_EXPIRED': '対象日を過ぎた計画です。新しく作り直してください',
              })
            : isPlanDelete(r)
            ? ResponseBody.fromString('', 204)
            : null,
      );

      await _revise(tester, '14時に変更');
      expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('revise-submit')))
            .onPressed,
        isNull,
      );
      await _tap(tester, 'plan-delete');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expect(_sent(env).last.method, 'DELETE');
      expectScreen('ホーム');
    });

    testWidgets('見つからない・確認の途中・作れなかった計画の表示には、ボタンを出さない', (tester) async {
      await _pump(
        tester,
        plan: planJson(status: 'error', items: const []),
      );
      expect(find.byKey(const Key('plan-delete')), findsNothing);
    });
  });

  testWidgets('生成回数が上限なら、修正は押せない。削除は押せる', (tester) async {
    await _pump(tester, plan: _plan(used: 20));

    expect(find.textContaining('本日の生成回数の上限に達しました'), findsOneWidget);
    final submit = tester.widget<FilledButton>(
      find.byKey(const Key('revise-submit')),
    );
    expect(submit.onPressed, isNull);
    final delete = tester.widget<OutlinedButton>(
      find.byKey(const Key('delete-3')),
    );
    expect(delete.onPressed, isNotNull);
  });

  testWidgets('回数が戻る時刻を過ぎていれば、上限の表示のままにせず、修正を押せる', (tester) async {
    await _pump(
      tester,
      plan: {
        ..._plan(used: 20),
        'quota': {'used': 20, 'limit': 20, 'resetAt': '2026-11-12T15:00:00Z'},
      },
    );

    expect(find.textContaining('本日の生成回数の上限に達しました'), findsNothing);
    final submit = tester.widget<FilledButton>(
      find.byKey(const Key('revise-submit')),
    );
    expect(submit.onPressed, isNotNull);
  });

  testWidgets('場所の無い計画では、地図の代わりに文を出す', (tester) async {
    await _pump(
      tester,
      plan: planJson(
        items: [
          itemJson(1, 'errand', '04:00', '05:00', title: '用事', sourceId: 'e1'),
        ],
      ),
    );
    expect(find.text('地図に表示できる場所がありません'), findsOneWidget);
    expect(find.text('タイムライン'), findsOneWidget);
  });

  group('地図／均等／一覧の切替', () {
    Finder map() => find.bySemanticsLabel(RegExp('行動計画ルート地図'));

    testWidgets('既定は均等。一覧は地図を出さず、地図は画面の高さの約 65% にする', (tester) async {
      await _pump(tester);
      expect(tester.getSize(map()).height, 240);

      await _tap(tester, 'view-list');
      expect(map(), findsNothing);
      expect(find.text('タイムライン'), findsOneWidget);
      expect(find.byKey(const Key('timeline-1')), findsOneWidget);

      await _tap(tester, 'view-map');
      expect(tester.getSize(map()).height, closeTo(844 * 0.65, 0.1));
      await _tap(tester, 'view-balanced');
      expect(tester.getSize(map()).height, 240);
      expect(tester.takeException(), isNull);
    });

    testWidgets('Web 幅（1280）：地図は地図2：右1、均等は左右、一覧は地図なし。はみ出さない', (tester) async {
      await _pump(tester, width: 1280);
      final balanced = tester.getSize(map());
      expect(balanced, const Size(420, 360));

      await _tap(tester, 'view-map');
      final large = tester.getSize(map());
      final timeline = tester.getSize(find.byType(PlanTimeline));
      expect(large.height, closeTo(844 * 0.65, 0.1));
      expect(large.width, greaterThan(timeline.width * 1.8));
      expect(
        tester.getTopLeft(map()).dx,
        lessThan(tester.getTopLeft(find.text('タイムライン')).dx),
      );

      await _tap(tester, 'view-list');
      expect(map(), findsNothing);
      await _tap(tester, 'expand-2');
      expect(tester.takeException(), isNull);
    });

    testWidgets('修正・削除のあとも、選んだ表示のままにする', (tester) async {
      final env = await _pump(
        tester,
        handler: (r) =>
            r.method == 'GET' ? null : planResponse(r, _plan(withStop: false)),
      );
      await _tap(tester, 'view-list');
      await _revise(tester, 'パンは買わなくていい');
      expect(find.text('計画を修正しました'), findsOneWidget);
      expect(map(), findsNothing);

      await _tap(tester, 'view-map');
      await _tap(tester, 'expand-3');
      await _tap(tester, 'delete-3');
      await tester.tap(find.text('はい'));
      await tester.pumpAndSettle();
      expect(_sent(env).last.method, 'DELETE');
      expect(tester.getSize(map()).height, closeTo(844 * 0.65, 0.1));
    });
  });

  testWidgets('Web 幅（1280）では、地図とタイムラインを左右に並べ、はみ出さない', (tester) async {
    await _pump(tester, width: 1280);

    final map = tester.getTopLeft(find.bySemanticsLabel(RegExp('行動計画ルート地図')));
    final timeline = tester.getTopLeft(find.text('タイムライン'));
    expect(map.dx, lessThan(timeline.dx));
    await _tap(tester, 'expand-2');
    expect(tester.takeException(), isNull);
  });
}
