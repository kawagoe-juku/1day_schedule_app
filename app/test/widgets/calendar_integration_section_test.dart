import 'dart:async';

import 'package:ai_schedule_app/api/api_client.dart';
import 'package:ai_schedule_app/routing/app_router.dart';
import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../api/fake_http_adapter.dart';
import '../helpers.dart';

const _list = '/api/integrations';
const _google = '/api/integrations/google';
const _outlook = '/api/integrations/outlook';

/// 設定画面を開く（カレンダー連携の区分は、この画面の中にある）。
Future<TestEnvironment> _pump(
  WidgetTester tester, {
  double width = 390,
  void Function(TestEnvironment env)? prepare,
}) {
  final env = TestEnvironment()..addUser(signedIn: true);
  prepare?.call(env);
  return pumpApp(tester, env: env, width: width, initialLocation: '/settings');
}

/// 画面の外にあっても、スクロールしてから押す。
Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

bool _enabled(WidgetTester tester, String key) =>
    tester.widget<OutlinedButton>(find.byKey(Key(key))).onPressed != null;

Future<void> _answer(WidgetTester tester, String label) async {
  await tester.tap(find.text(label));
  await tester.pumpAndSettle();
}

void _connected(TestEnvironment env) {
  env.integrations['google'] = {
    'status': 'connected',
    'connectedAt': '2026-12-01T10:00:00+09:00',
    'lastSyncedAt': '2026-12-09T08:05:00+09:00',
  };
  env.integrations['outlook'] = {
    'status': 'error',
    'connectedAt': '2026-12-02T10:00:00+09:00',
  };
}

void main() {
  testWidgets('未連携：連携先ごとに「未連携」と「連携」のボタンを出す', (tester) async {
    await _pump(tester);
    expect(find.text('未連携'), findsNWidgets(2));
    expect(find.text('Google カレンダーと連携'), findsOneWidget);
    expect(find.text('Outlook カレンダーと連携'), findsOneWidget);
    expect(find.text('連携を解除'), findsNothing);
    expect(find.textContaining('カレンダー予定の利用に同意'), findsWidgets);
    // 連携すると同意がオンになることを、あらかじめ伝える
    expect(
      find.textContaining('連携すると、プライバシー設定の「カレンダー予定の利用に同意」がオンになります'),
      findsOneWidget,
    );
  });

  testWidgets('連携中は連携日と最終取得、切れたら再連携の案内を出す', (tester) async {
    await _pump(tester, prepare: _connected);
    expect(find.text('連携中（12月1日から）・最終取得 12月9日 08:05'), findsOneWidget);
    // 連携中は「連携」を出さず、解除だけ
    expect(find.byKey(const Key('calendar-google')), findsNothing);
    expect(find.byKey(const Key('calendar-google-disconnect')), findsOneWidget);
    // 切れた連携は、再連携と解除
    expect(find.text('連携が切れました。もう一度連携してください'), findsOneWidget);
    expect(find.widgetWithText(OutlinedButton, '再連携'), findsOneWidget);
    expect(
      find.byKey(const Key('calendar-outlook-disconnect')),
      findsOneWidget,
    );
  });

  testWidgets('「連携」を押すと、サーバが返した同意画面の URL へ移る', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'calendar-google');

    expect(env.requestsTo(_google, method: 'POST'), hasLength(1));
    expect(env.openedUrls, ['https://provider.example.com/auth?p=google']);
    // 移るまでの間は、もう一度押せない（少し待つと戻る）
    expect(_enabled(tester, 'calendar-google'), isFalse);
    expect(_enabled(tester, 'calendar-outlook'), isFalse);
    await tester.pump(const Duration(seconds: 5));
    expect(_enabled(tester, 'calendar-google'), isTrue);
  });

  testWidgets('切れた連携の「再連携」も、同じ流れで始める', (tester) async {
    final env = await _pump(tester, prepare: _connected);
    await _tap(tester, 'calendar-outlook');
    expect(env.openedUrls, ['https://provider.example.com/auth?p=outlook']);
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('応答を待つ間は押せず、501 なら「現在ご利用いただけません」と出す', (tester) async {
    final response = Completer<ResponseBody>();
    final env = await _pump(
      tester,
      prepare: (env) => env.failures[_google] = (_) => response.future,
    );
    await tester.ensureVisible(find.byKey(const Key('calendar-google')));
    await tester.tap(find.byKey(const Key('calendar-google')));
    await tester.pump();
    expect(_enabled(tester, 'calendar-google'), isFalse);

    response.complete(errorResponse(501, 'FEATURE_DISABLED', 'この機能は現在利用できません'));
    await tester.pumpAndSettle();
    expect(find.text('現在ご利用いただけません'), findsOneWidget);
    expect(env.openedUrls, isEmpty);
    expect(_enabled(tester, 'calendar-google'), isTrue);

    // もう一度押して成功したら、エラーの文を消す
    await _tap(tester, 'calendar-google');
    expect(find.text('現在ご利用いただけません'), findsNothing);
    expect(env.openedUrls, hasLength(1));
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('応答を待つ間に設定画面を離れたら、同意画面へは移らない', (tester) async {
    final response = Completer<ResponseBody>();
    final env = await _pump(
      tester,
      prepare: (env) => env.failures[_google] = (_) => response.future,
    );
    await tester.ensureVisible(find.byKey(const Key('calendar-google')));
    await tester.tap(find.byKey(const Key('calendar-google')));
    await tester.pump();

    containerOf(tester).read(routerProvider).go('/');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('calendar-google')), findsNothing);

    response.complete(
      FakeHttpAdapter.jsonResponse(200, {
        'authorizationUrl': 'https://provider.example.com/auth?p=google',
      }),
    );
    await tester.pumpAndSettle();
    expect(env.requestsTo(_google, method: 'POST'), hasLength(1));
    expect(env.openedUrls, isEmpty);
  });

  testWidgets('ほかの失敗は、サーバの文をその連携先の下に出す', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) => env.failures[_outlook] = (_) =>
          errorResponse(502, 'EXTERNAL_SERVICE_ERROR', '外部サービスの呼び出しに失敗しました'),
    );
    await _tap(tester, 'calendar-outlook');
    expect(find.text('外部サービスの呼び出しに失敗しました'), findsOneWidget);
    expect(env.openedUrls, isEmpty);
  });

  testWidgets('解除：「いいえ」なら何もしない。「はい」で解除して、状態を取り直す（IT-137）', (tester) async {
    final env = await _pump(tester, prepare: _connected);

    await _tap(tester, 'calendar-google-disconnect');
    expect(find.textContaining('取り込んだ予定も消えます'), findsOneWidget);
    await _answer(tester, 'いいえ');
    expect(env.requestsTo(_google, method: 'DELETE'), isEmpty);

    await _tap(tester, 'calendar-google-disconnect');
    await _answer(tester, 'はい');
    expect(env.requestsTo(_google, method: 'DELETE'), hasLength(1));
    // 解除だけ、応答が始まるまでの待ちを延ばす（サーバが取り消しを最大 10 秒待つ）。ほかは既定のまま
    expect(
      env.requestsTo(_google, method: 'DELETE').single.connectTimeout,
      apiRevokeConnectTimeout,
    );
    expect(env.requestsTo(_list).first.connectTimeout, apiConnectTimeout);
    expect(find.text('連携を解除しました'), findsOneWidget);
    expect(env.requestsTo(_list), hasLength(2));
    expect(find.text('Google カレンダーと連携'), findsOneWidget);
    expect(find.text('未連携'), findsOneWidget);
  });

  testWidgets('解除に失敗したら、理由を出して連携は残す', (tester) async {
    await _pump(
      tester,
      prepare: (env) {
        _connected(env);
        env.failures[_google] = (_) =>
            errorResponse(502, 'EXTERNAL_SERVICE_ERROR', '外部サービスの呼び出しに失敗しました');
      },
    );
    await _tap(tester, 'calendar-google-disconnect');
    await _answer(tester, 'はい');
    expect(find.text('外部サービスの呼び出しに失敗しました'), findsOneWidget);
    expect(find.byKey(const Key('calendar-google-disconnect')), findsOneWidget);
    expect(_enabled(tester, 'calendar-google-disconnect'), isTrue);
  });

  testWidgets('状態を取得できなくても、ほかの設定は使える。再試行で取り直す', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) =>
          env.failures[_list] = (_) =>
              errorResponse(500, 'INTERNAL_ERROR', '失敗'),
    );
    expectScreen('アカウント・設定');
    expect(find.byType(LoadErrorView), findsOneWidget);
    expect(find.byKey(const Key('settings-save')), findsOneWidget);

    await tapButton(tester, '再試行');
    expect(find.byType(LoadErrorView), findsNothing);
    expect(find.text('未連携'), findsNWidgets(2));
    expect(env.requestsTo(_list), hasLength(2));
  });

  for (final width in [390.0, 1280.0]) {
    testWidgets('幅 ${width.toInt()} で、どの状態でもはみ出さない', (tester) async {
      await _pump(tester, width: width, prepare: _connected);
      expect(tester.takeException(), isNull);
      await tester.ensureVisible(
        find.byKey(const Key('calendar-outlook-disconnect')),
      );
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    });
  }
}
