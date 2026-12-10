import 'dart:async';

import 'package:ai_schedule_app/api/api_exception.dart';
import 'package:ai_schedule_app/auth/session_controller.dart';
import 'package:ai_schedule_app/plans/plan_providers.dart';
import 'package:ai_schedule_app/plans/plan_store.dart';
import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../helpers.dart';
import '../plans/plan_fixtures.dart';

const _text = '明日、東京駅に13時に待ち合わせ';

/// ホームを開き、計画の API の応答を決める。
Future<TestEnvironment> _pumpHome(
  WidgetTester tester,
  FutureOr<ResponseBody> Function(RequestOptions request) handler, {
  double width = 390,
}) async {
  final env = await pumpApp(tester, width: width);
  env.planHandler = handler;
  return env;
}

/// 画面の外にあっても、見える位置まで動かしてから押す。
Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

Future<void> _generate(WidgetTester tester, [String text = _text]) async {
  await enter(tester, 'home-input', text);
  await _tap(tester, 'home-generate');
}

/// 送信（生成・回答）だけを取り出す（結果画面の取得は除く）。
List<RequestOptions> posts(TestEnvironment env) => [
  for (final request in env.planRequests)
    if (request.method == 'POST') request,
];

Map<String, Object?> _clarifying(Map<String, Object?> clarification) =>
    planJson(status: 'clarifying', clarification: clarification);

void main() {
  testWidgets('用事入力は500文字まで。空のまま計画生成を押すと、エラーを出して送らない', (tester) async {
    final env = await _pumpHome(tester, (r) => planResponse(r, planJson()));

    await _tap(tester, 'home-generate');
    expect(find.text('用事を入力してください'), findsOneWidget);
    expect(env.planRequests, isEmpty);

    // 入力を始めたら、エラーは消える
    await enter(tester, 'home-input', '明');
    await tester.pump();
    expect(find.text('用事を入力してください'), findsNothing);

    await enter(tester, 'home-input', 'あ' * 501);
    final field = tester.widget<TextField>(find.byKey(const Key('home-input')));
    expect(field.controller!.text.length, 500);
  });

  testWidgets('計画が完成したら、行動計画結果へ進む。買う品目を覚えておく', (tester) async {
    final env = await _pumpHome(
      tester,
      (r) => planResponse(
        r,
        planJson(
          purchaseItems: [
            {
              'sourceId': 's1',
              'items': ['カレーの食材'],
            },
          ],
        ),
      ),
    );

    await _generate(tester);
    expect(currentLocation(tester), '/plans/12');
    expect(bodyOf(env.planRequests.first), {'inputText': _text});
    final items = containerOf(tester).read(purchaseItemsProvider)[12];
    expect(items?.single.items, ['カレーの食材']);
  });

  testWidgets('質問は入力欄の場所にカードで出る。回答すると clarify を呼び、結果へ進む', (tester) async {
    final env = await _pumpHome(
      tester,
      (r) => planResponse(
        r,
        r.uri.path == '/agent/plans'
            ? {
                ..._clarifying(clarificationJson(token: 7)),
                'purchaseItems': [
                  {
                    'sourceId': 's1',
                    'items': ['カレーの食材'],
                  },
                ],
              }
            : planJson(assumptions: ['「打ち合わせ」の所要時間を 60 分と仮定しました']),
      ),
    );

    await _generate(tester);
    expectScreen('ホーム');
    expect(find.text('「打ち合わせ」について、開始の時刻を教えてください'), findsOneWidget);
    expect(find.text('確認 1/2'), findsOneWidget);
    expect(find.byKey(const Key('home-input')), findsNothing);
    expect(find.byType(Dialog), findsNothing);

    // 空の回答は送らない。回答欄は500文字まで
    await _tap(tester, 'clarify-submit');
    expect(find.text('回答を入力してください'), findsOneWidget);
    expect(env.planRequests, hasLength(1));
    await enter(tester, 'clarify-answer', 'い' * 501);
    final answer = tester.widget<TextField>(
      find.byKey(const Key('clarify-answer')),
    );
    expect(answer.controller!.text.length, 500);

    await enter(tester, 'clarify-answer', '15時');
    await _tap(tester, 'clarify-submit');
    final request = env.planRequests[1];
    expect(request.uri.path, '/agent/plans/12/clarify');
    expect(bodyOf(request), {'token': 7, 'answer': '15時'});
    expect(currentLocation(tester), '/plans/12');
    // 買う品目は最初の応答（確認待ち）にだけ入る。品目の無い回答の応答で、消さない
    final items = containerOf(tester).read(purchaseItemsProvider)[12];
    expect(items?.single.items, ['カレーの食材']);
  });

  testWidgets('2回目の質問には、最後の確認であることを出す。入力をやり直すと、入力文を残して戻る', (tester) async {
    await _pumpHome(
      tester,
      (r) => planResponse(
        r,
        _clarifying(
          clarificationJson(
            token: r.uri.path == '/agent/plans' ? 1 : 2,
            count: r.uri.path == '/agent/plans' ? 1 : 2,
          ),
        ),
      ),
    );

    await _generate(tester);
    await enter(tester, 'clarify-answer', 'わからない');
    await _tap(tester, 'clarify-submit');
    expect(find.textContaining('確認 2/2'), findsOneWidget);
    expect(find.textContaining('これが最後の確認です'), findsOneWidget);
    // 新しい確認では、回答欄が空に戻る
    expect(find.text('わからない'), findsNothing);

    await tester.tap(find.text('入力をやり直す'));
    await tester.pumpAndSettle();
    expect(find.text(_text), findsOneWidget);
  });

  testWidgets('場所の候補は、選ぶか自由入力で回答する', (tester) async {
    final env = await _pumpHome(
      tester,
      (r) => planResponse(
        r,
        _clarifying(
          clarificationJson(
            kind: 'place',
            question: '「歯医者」の場所はどちらですか？',
            options: [
              {
                'id': 'p1',
                'group': 'place',
                'label': 'みどり歯科',
                'detail': '東京都世田谷区1-1',
              },
              {'id': 'p2', 'group': 'place', 'label': 'あおば歯科'},
            ],
          ),
        ),
      ),
    );

    await _generate(tester);
    expect(find.text('東京都世田谷区1-1'), findsOneWidget);
    await _tap(tester, 'clarify-submit');
    expect(find.text('場所を選ぶか、入力してください'), findsOneWidget);

    await _tap(tester, 'clarify-place-p2');
    await _tap(tester, 'clarify-submit');
    expect(bodyOf(env.planRequests.last), {
      'token': 1,
      'selectedIds': ['p2'],
    });

    await _tap(tester, 'clarify-place-other');
    await enter(tester, 'clarify-place-text', '渋谷のさくら歯科');
    await _tap(tester, 'clarify-submit');
    expect(bodyOf(env.planRequests.last), {'token': 1, 'answer': '渋谷のさくら歯科'});
  });

  group('予定の一覧', () {
    Map<String, Object?> errand(
      String id,
      String label,
      String start,
      String end, {
      bool needsPlace = false,
      String source = 'input',
    }) => {
      'id': id,
      'group': 'errand',
      'label': label,
      'source': source,
      'startTime': '2026-11-12T$start:00Z',
      'endTime': '2026-11-12T$end:00Z',
      'selected': true,
      'needsPlace': needsPlace,
    };
    const stop = {
      'id': 's1',
      'group': 'stop',
      'label': 'スーパー',
      'selected': true,
    };
    Map<String, Object?> selection(List<Map<String, Object?>> options) =>
        _clarifying(
          clarificationJson(
            kind: 'selection',
            count: 0,
            question: '計画に入れる予定を選んでください',
            options: options,
          ),
        );

    testWidgets('初期値で選ばれ、迎え方・いったん帰宅の指定を付けて送る', (tester) async {
      final env = await _pumpHome(
        tester,
        (r) => planResponse(
          r,
          selection([
            errand('e1', '打ち合わせ', '01:00', '02:00'),
            errand(
              'e2',
              '来客',
              '06:00',
              '07:00',
              needsPlace: true,
              source: 'calendar',
            ),
            stop,
          ]),
        ),
      );

      await _generate(tester);
      expect(find.textContaining('確認 '), findsNothing);
      expect(find.text('10:00–11:00・入力'), findsOneWidget);
      expect(find.text('15:00–16:00・カレンダー'), findsOneWidget);
      expect(find.text('立寄り'), findsOneWidget);

      // 迎え方で「場所を入力」を選ぶと、場所が必須になる
      await _tap(tester, 'clarify-at-e2-place');
      await _tap(tester, 'clarify-submit');
      expect(find.text('場所を入力してください'), findsOneWidget);
      await enter(tester, 'clarify-at-text-e2', '渋谷のカフェ');
      // 終了から次の開始まで 3 時間以上あるので、いったん帰宅を選べる
      await _tap(tester, 'clarify-home-between-e1');
      await _tap(tester, 'clarify-submit');
      expect(bodyOf(env.planRequests.last), {
        'token': 1,
        'selectedIds': ['e1', 'e2', 's1'],
        'places': [
          {'id': 'e2', 'at': 'place', 'text': '渋谷のカフェ'},
        ],
        'homeBetween': ['e1'],
      });

      // 予定を外すと、迎え方と帰宅の指定は送らない
      await _tap(tester, 'clarify-select-e2');
      expect(find.byKey(const Key('clarify-home-between-e1')), findsNothing);
      await _tap(tester, 'clarify-submit');
      expect(bodyOf(env.planRequests.last), {
        'token': 1,
        'selectedIds': ['e1', 's1'],
      });
    });

    testWidgets('件数の上限と下限を確かめる', (tester) async {
      final env = await _pumpHome(
        tester,
        (r) => planResponse(
          r,
          selection([
            for (var i = 1; i <= 6; i++)
              errand('e$i', '用事$i', '0$i:00', '0$i:30'),
          ]),
        ),
      );

      await _generate(tester);
      await _tap(tester, 'clarify-submit');
      expect(find.text('用事は5件まで選べます'), findsOneWidget);
      for (var i = 1; i <= 6; i++) {
        await _tap(tester, 'clarify-select-e$i');
      }
      await _tap(tester, 'clarify-submit');
      expect(find.text('1件以上選んでください'), findsOneWidget);
      expect(env.planRequests, hasLength(1));
    });
  });

  testWidgets('上限（429）と入力の誤り（400）は、サーバの文をそのまま出す', (tester) async {
    var status = 429;
    await _pumpHome(
      tester,
      (r) => status == 429
          ? errorResponse(429, 'RATE_LIMITED', '本日の生成回数の上限（20回）に達しました')
          : errorResponse(400, 'VALIDATION_ERROR', '入力内容を確認してください', {
              'inputText': '今日か明日の計画だけ作れます',
            }),
    );

    await _generate(tester);
    expect(find.text('本日の生成回数の上限（20回）に達しました'), findsOneWidget);
    expect(find.text(LoadErrorView.retryLabel), findsNothing);

    status = 400;
    await _generate(tester, '来週、東京駅に13時');
    expect(find.text('今日か明日の計画だけ作れます'), findsOneWidget);
    expect(find.text('本日の生成回数の上限（20回）に達しました'), findsNothing);
  });

  testWidgets('15秒で応答が無ければ打ち切り、領域内にエラーと再試行を出す。送信中は連打しても1件だけ', (tester) async {
    FutureOr<ResponseBody>? reply = Completer<ResponseBody>().future;
    final env = await _pumpHome(
      tester,
      (r) => reply ?? planResponse(r, planJson()),
    );

    await enter(tester, 'home-input', _text);
    await tester.tap(find.byKey(const Key('home-generate')));
    await tester.pump();
    expect(find.text('計画を作成しています…'), findsOneWidget);
    await tester.tap(find.byKey(const Key('home-generate')));
    await tester.pump(const Duration(seconds: 14));
    expect(env.planRequests, hasLength(1));
    expect(find.text(ApiException.timeoutMessage), findsNothing);

    await tester.pump(const Duration(seconds: 1));
    await tester.pumpAndSettle();
    expect(find.text(ApiException.timeoutMessage), findsOneWidget);
    expectScreen('ホーム');

    reply = null;
    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(posts(env), hasLength(2));
    expect(currentLocation(tester), '/plans/12');
  });

  testWidgets('外部サービスの失敗（502）は領域内に出し、再試行で同じ回答を送り直す', (tester) async {
    var failing = false;
    final env = await _pumpHome(tester, (r) {
      if (failing) {
        return errorResponse(
          502,
          'EXTERNAL_SERVICE_ERROR',
          '外部サービスの呼び出しに失敗しました',
        );
      }
      return planResponse(
        r,
        r.uri.path == '/agent/plans'
            ? _clarifying(clarificationJson())
            : planJson(),
      );
    });

    await _generate(tester);
    failing = true;
    await enter(tester, 'clarify-answer', '15時');
    await _tap(tester, 'clarify-submit');
    expect(find.text('外部サービスの呼び出しに失敗しました'), findsOneWidget);
    expect(find.byKey(const Key('clarify-answer')), findsOneWidget);

    failing = false;
    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(posts(env), hasLength(3));
    expect(bodyOf(posts(env)[2]), bodyOf(posts(env)[1]));
    expect(currentLocation(tester), '/plans/12');
  });

  testWidgets('自宅が未設定なら、プロファイル編集へ案内する', (tester) async {
    await _pumpHome(
      tester,
      (r) => errorResponse(409, 'CONFLICT', '現在の状態では実行できません', {
        'HOME_NOT_SET': '自宅の住所を設定してください',
      }),
    );

    await _generate(tester);
    expect(find.textContaining('自宅の住所が未設定です'), findsOneWidget);
    await tapButton(tester, 'プロファイル編集へ');
    expectScreen('プロファイル編集');
  });

  testWidgets('確認の番号が合わなければ（409）、計画を取り直して新しい確認を出す', (tester) async {
    final env = await _pumpHome(
      tester,
      (r) => switch (r.uri.path) {
        '/agent/plans/12/clarify' => errorResponse(
          409,
          'CONFLICT',
          '現在の状態では実行できません',
          {'TOKEN_MISMATCH': '確認の内容が変わっています'},
        ),
        '/agent/plans/12' => planResponse(
          r,
          _clarifying(clarificationJson(token: 9, question: '何時ごろまでですか？')),
        ),
        _ => planResponse(r, _clarifying(clarificationJson())),
      },
    );

    await _generate(tester);
    await enter(tester, 'clarify-answer', '15時');
    await _tap(tester, 'clarify-submit');
    expect(env.planRequests.last.method, 'GET');
    expect(find.text('何時ごろまでですか？'), findsOneWidget);
    expect(find.text('確認の内容が更新されました。もう一度回答してください'), findsOneWidget);
  });

  group('確認質問の途中からの再開', () {
    /// 確認の途中の計画 ID がブラウザに残った状態で、ホームを開く（再読み込みのあと）。
    Future<TestEnvironment> reopen(
      WidgetTester tester,
      FutureOr<ResponseBody> Function(RequestOptions request) handler,
    ) {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.planHandler = handler;
      env.stored['home.pendingPlanId'] = 12;
      return pumpApp(tester, env: env);
    }

    testWidgets('確認待ちになったら計画の ID を覚え、完成したら忘れる', (tester) async {
      await _pumpHome(
        tester,
        (r) => planResponse(
          r,
          r.uri.path == '/agent/plans'
              ? _clarifying(clarificationJson())
              : planJson(),
        ),
      );
      expect(await PlanStore.pendingPlanId(), isNull);
      await _generate(tester);
      expect(await PlanStore.pendingPlanId(), 12);

      await enter(tester, 'clarify-answer', '15時');
      await _tap(tester, 'clarify-submit');
      expect(currentLocation(tester), '/plans/12');
      expect(await PlanStore.pendingPlanId(), isNull);
    });

    testWidgets('再読み込みのあと、続きの確認カードを出し、続きから答えられる', (tester) async {
      final env = await reopen(
        tester,
        (r) => planResponse(
          r,
          r.method == 'GET'
              ? _clarifying(clarificationJson(token: 7, question: '何時ごろですか？'))
              : planJson(),
        ),
      );
      expect(env.planRequests.single.uri.path, '/agent/plans/12');
      expect(find.text('何時ごろですか？'), findsOneWidget);
      expect(find.byKey(const Key('home-input')), findsNothing);

      // 続きから答えられる
      await enter(tester, 'clarify-answer', '15時');
      await _tap(tester, 'clarify-submit');
      expect(bodyOf(posts(env).single), {'token': 7, 'answer': '15時'});
      expect(currentLocation(tester), '/plans/12');
    });

    testWidgets('対象日が今日の計画は、続きの確認カードを出す', (tester) async {
      await reopen(
        tester,
        (r) => planResponse(r, {
          ..._clarifying(clarificationJson()),
          'targetDate': '2026-11-11',
        }),
      );
      expect(find.byKey(const Key('clarify-answer')), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), 12);
    });

    testWidgets('対象日を過ぎた計画は、確認カードを出さず、ID を忘れて通常入力を出す', (tester) async {
      final env = await reopen(
        tester,
        (r) => planResponse(r, {
          ..._clarifying(clarificationJson()),
          'targetDate': '2026-11-10',
        }),
      );
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expect(find.byKey(const Key('clarify-answer')), findsNothing);
      expect(await PlanStore.pendingPlanId(), isNull);
      expect(posts(env), isEmpty);
    });

    testWidgets('再開したカードで「入力をやり直す」と、元の入力文に戻って ID を忘れる', (tester) async {
      await reopen(
        tester,
        (r) => planResponse(r, _clarifying(clarificationJson())),
      );
      await tester.tap(find.text('入力をやり直す'));
      await tester.pumpAndSettle();
      expect(find.text(_text), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), isNull);
    });

    testWidgets('完成済みの計画なら、ID を忘れて通常入力を出す', (tester) async {
      await reopen(tester, (r) => planResponse(r, planJson()));
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expectScreen('ホーム');
      expect(await PlanStore.pendingPlanId(), isNull);
    });

    testWidgets('見つからない計画なら、ID を忘れて通常入力を出す', (tester) async {
      await reopen(
        tester,
        (r) => errorResponse(404, 'NOT_FOUND', '対象が見つかりません'),
      );
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), isNull);
    });

    testWidgets('サーバの一時的な失敗（502）では、通常入力を出し、ID は残す', (tester) async {
      await reopen(
        tester,
        (r) =>
            errorResponse(502, 'EXTERNAL_SERVICE_ERROR', '外部サービスの呼び出しに失敗しました'),
      );
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), 12);
    });

    testWidgets('取り直しは 5 秒で打ち切り、通常入力を出す。ID は残す', (tester) async {
      final start = tester.binding.clock.now();
      await reopen(tester, (r) => Completer<ResponseBody>().future);
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      // 計画の API の上限（15 秒）までは待たない
      expect(
        tester.binding.clock.now().difference(start),
        lessThan(planRequestTimeout),
      );
      expect(await PlanStore.pendingPlanId(), 12);
    });

    testWidgets('未ログインで開いたとき・サインインの直後に、残っていた覚え書きを消す', (tester) async {
      final env = TestEnvironment()..addUser();
      env.stored['home.pendingPlanId'] = 12;
      env.stored['plan.purchaseItems.12'] =
          '[{"sourceId":"s1","items":["カレーの食材"]}]';
      await pumpApp(tester, env: env);
      expectScreen('ログイン');
      expect(await PlanStore.pendingPlanId(), isNull);
      expect(await PlanStore.purchaseItems(12), isNull);

      // サインアウトの消去より後に、保存が終わった場合
      await PlanStore.savePurchaseItems(12, const []);
      await enter(tester, 'auth-email', testEmail);
      await enter(tester, 'auth-password', testPassword);
      await tapKey(tester, 'auth-submit');
      expectScreen('ホーム');
      expect(await PlanStore.purchaseItems(12), isNull);
    });

    testWidgets('無操作のまま24時間たっていたら、覚え書きも消す', (tester) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.stored['home.pendingPlanId'] = 12;
      env.stored['plan.purchaseItems.12'] = '[]';
      env.activity.value = env.now.subtract(sessionIdleTimeout);
      await pumpApp(tester, env: env);
      expectScreen('ログイン');
      expect(await PlanStore.pendingPlanId(), isNull);
      expect(await PlanStore.purchaseItems(12), isNull);
    });

    testWidgets('通信できないときは、通常入力を出し、ID は残す', (tester) async {
      await reopen(
        tester,
        (r) => throw DioException.connectionError(
          requestOptions: r,
          reason: 'テスト用の通信エラー',
        ),
      );
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), 12);
    });

    testWidgets('回答した計画が無くなっていたら（404）、通常入力に戻して ID を忘れる', (tester) async {
      await _pumpHome(
        tester,
        (r) => r.uri.path == '/agent/plans'
            ? planResponse(r, _clarifying(clarificationJson()))
            : errorResponse(404, 'NOT_FOUND', '対象が見つかりません'),
      );
      await _generate(tester);
      await enter(tester, 'clarify-answer', '15時');
      await _tap(tester, 'clarify-submit');
      expect(find.byKey(const Key('home-input')), findsOneWidget);
      expect(find.textContaining('確認の途中の計画が見つかりません'), findsOneWidget);
      expect(await PlanStore.pendingPlanId(), isNull);
    });

    testWidgets('ログアウトすると、確認の途中の計画と買う品目を消す', (tester) async {
      await _pumpHome(
        tester,
        (r) => planResponse(r, {
          ..._clarifying(clarificationJson()),
          'purchaseItems': [
            {
              'sourceId': 's1',
              'items': ['カレーの食材'],
            },
          ],
        }),
      );
      await _generate(tester);
      expect(await PlanStore.purchaseItems(12), isNotNull);

      await containerOf(tester)
          .read(sessionControllerProvider.notifier)
          .signOut();
      await tester.pumpAndSettle();
      expectScreen('ログイン');
      expect(await PlanStore.pendingPlanId(), isNull);
      expect(await PlanStore.purchaseItems(12), isNull);
      expect(containerOf(tester).read(purchaseItemsProvider), isEmpty);
    });
  });

  testWidgets('対象日を過ぎた計画（409）は、通常入力に戻す', (tester) async {
    await _pumpHome(
      tester,
      (r) => r.uri.path == '/agent/plans'
          ? planResponse(r, _clarifying(clarificationJson()))
          : errorResponse(409, 'CONFLICT', '現在の状態では実行できません', {
              'PLAN_EXPIRED': '対象日を過ぎた計画です',
            }),
    );

    await _generate(tester);
    await enter(tester, 'clarify-answer', '15時');
    await _tap(tester, 'clarify-submit');
    expect(find.byKey(const Key('home-input')), findsOneWidget);
    expect(find.textContaining('対象日を過ぎたため、続けられません'), findsOneWidget);
    expect(await PlanStore.pendingPlanId(), isNull);
  });

  testWidgets('計画を作れなかったとき（status=error）は、理由を出して入力に戻す', (tester) async {
    await _pumpHome(
      tester,
      (r) => planResponse(
        r,
        planJson(status: 'error', warnings: ['「歯医者」は、場所が決まらなかったため、計画から外しました']),
      ),
    );

    await _generate(tester);
    expectScreen('ホーム');
    expect(find.text('計画を作れませんでした'), findsOneWidget);
    expect(find.textContaining('場所が決まらなかったため'), findsOneWidget);
  });

  testWidgets('ショートカットから各画面へ移動できる。音声入力は押せない', (tester) async {
    final env = await _pumpHome(tester, (r) => planResponse(r, planJson()));

    final voice = tester.widget<OutlinedButton>(
      find.widgetWithText(OutlinedButton, '音声入力（準備中）'),
    );
    expect(voice.onPressed, isNull);
    for (final MapEntry(key: button, value: screen) in const {
      'ルーティン': 'ルーティン設定',
      'メモ': 'メモ・買い物リスト',
      '設定': 'アカウント・設定',
    }.entries) {
      await tapButton(tester, button);
      expectScreen(screen);
      await tester.tap(find.byTooltip('戻る'));
      await tester.pumpAndSettle();
    }
    expect(env.planRequests, isEmpty);
  });

  testWidgets('Web 幅（1280）でも、入力・確認カードがはみ出さない', (tester) async {
    await _pumpHome(
      tester,
      (r) => planResponse(r, _clarifying(clarificationJson())),
      width: 1280,
    );

    expect(find.text('ショートカット'), findsOneWidget);
    await _generate(tester);
    expect(find.byKey(const Key('clarify-answer')), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
