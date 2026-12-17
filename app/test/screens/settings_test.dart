import 'dart:async';

import 'package:ai_schedule_app/api/api_client.dart';
import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../helpers.dart';

const _privacy = '/api/privacy-settings';
const _points = '/api/point-programs';
const _notification = '/api/notification-settings';

/// アカウント・設定画面を直接開く。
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

bool? _checked(WidgetTester tester, String key) =>
    tester.widget<CheckboxListTile>(find.byKey(Key(key))).value;

String _selected(WidgetTester tester) => tester
    .widget<RadioGroup<PriorityCondition>>(
      find.byType(RadioGroup<PriorityCondition>),
    )
    .groupValue!
    .name;

bool _canSave(WidgetTester tester) =>
    tester
        .widget<FilledButton>(find.byKey(const Key('settings-save')))
        .onPressed !=
    null;

Future<void> _answer(WidgetTester tester, String label) async {
  await tester.tap(find.text(label));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('4つの設定を取得して出す（IT-132）', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) {
        env.profile['priorityCondition'] = 'save_money';
        env.enabledPrograms = ['ponta'];
        env.privacySettings = {
          'memoUsageConsent': true,
          'locationUsageConsent': false,
          'calendarUsageConsent': false,
        };
        env.notificationEnabled = true;
      },
    );

    expectScreen('アカウント・設定');
    expect(_selected(tester), 'saveMoney');
    expect(_checked(tester, 'settings-point-ponta'), isTrue);
    expect(_checked(tester, 'settings-point-nanaco'), isFalse);
    expect(find.text('ローソン・成城石井・すき家 ほか'), findsOneWidget);
    expect(find.text('セブン-イレブン・イトーヨーカドー・デニーズ'), findsOneWidget);
    expect(_checked(tester, 'settings-privacy-memo'), isTrue);
    expect(_checked(tester, 'settings-privacy-location'), isFalse);
    expect(_checked(tester, 'settings-notification'), isTrue);
    expect(find.textContaining('通知は配信されません'), findsOneWidget);
    for (final path in ['/api/profile', _privacy, _points, _notification]) {
      expect(env.requestsTo(path), isNotEmpty, reason: path);
    }
    // 変更が無ければ、保存は押せない
    expect(_canSave(tester), isFalse);
  });

  testWidgets('カレンダー連携の状態を出す（未連携なら「連携」を押せる）', (tester) async {
    final env = await _pump(tester);
    expect(env.requestsTo('/api/integrations'), hasLength(1));
    for (final key in ['calendar-google', 'calendar-outlook']) {
      expect(
        tester.widget<OutlinedButton>(find.byKey(Key(key))).onPressed,
        isNotNull,
      );
    }
    expect(find.text('未連携'), findsNWidgets(2));
  });

  group('カレンダー連携から戻ってきたとき', () {
    for (final (result, message) in [
      ('connected', 'カレンダーと連携しました'),
      ('denied', '連携をキャンセルしました'),
      ('error', '連携できませんでした。もう一度お試しください'),
    ]) {
      testWidgets('integration=$result：結果を知らせて、クエリを消す', (tester) async {
        await pumpApp(tester, initialLocation: '/settings?integration=$result');
        expectScreen('アカウント・設定');
        expect(find.text(message), findsOneWidget);
        // 再読み込みしても、二重に知らせない
        expect(currentLocation(tester), '/settings');
      });
    }

    testWidgets('知らない値は知らせず、クエリだけ消す', (tester) async {
      await pumpApp(tester, initialLocation: '/settings?integration=xyz');
      expectScreen('アカウント・設定');
      expect(find.byType(SnackBar), findsNothing);
      expect(currentLocation(tester), '/settings');
    });

    testWidgets('ログインが切れていたら、ログインのあとで設定画面に戻って知らせる', (tester) async {
      final env = TestEnvironment()..addUser();
      await pumpApp(
        tester,
        env: env,
        initialLocation: '/settings?integration=connected',
      );
      expectScreen('ログイン');
      expect(find.text('カレンダーと連携しました'), findsNothing);

      await enter(tester, 'auth-email', testEmail);
      await enter(tester, 'auth-password', testPassword);
      await tapKey(tester, 'auth-submit');
      expectScreen('アカウント・設定');
      expect(find.text('カレンダーと連携しました'), findsOneWidget);
      expect(currentLocation(tester), '/settings');
    });
  });

  testWidgets('優先条件を変えて保存すると、その項目だけを送る（IT-133）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-priority-points');
    expect(_canSave(tester), isTrue);
    await _tap(tester, 'settings-save');

    final saved = env.requestsTo('/api/profile', method: 'PUT');
    expect(saved, hasLength(1));
    expect(bodyOf(saved.single), {'priorityCondition': 'points'});
    // 変えていない区分は送らない
    for (final path in [_privacy, _points, _notification]) {
      expect(env.requestsTo(path, method: 'PUT'), isEmpty, reason: path);
    }
    expect(find.text('保存しました'), findsOneWidget);
    // 取り直した値で出し直す
    expect(_selected(tester), 'points');
    expect(_canSave(tester), isFalse);
  });

  testWidgets('ポイントは、有効にするものをまとめて送る（IT-134）', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) => env.enabledPrograms = ['waon'],
    );

    await _tap(tester, 'settings-point-nanaco');
    await _tap(tester, 'settings-point-rakuten');
    await _tap(tester, 'settings-point-waon');
    await _tap(tester, 'settings-save');

    expect(bodyOf(env.requestsTo(_points, method: 'PUT').single), {
      'enabledProgramCodes': ['rakuten', 'nanaco'],
    });
    expect(_checked(tester, 'settings-point-nanaco'), isTrue);
    expect(_checked(tester, 'settings-point-waon'), isFalse);
  });

  testWidgets('プライバシーの同意3種と通知を保存する（IT-135・136）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-privacy-memo');
    await _tap(tester, 'settings-privacy-calendar');
    await _tap(tester, 'settings-notification');
    await _tap(tester, 'settings-save');

    expect(bodyOf(env.requestsTo(_privacy, method: 'PUT').single), {
      'memoUsageConsent': true,
      'locationUsageConsent': false,
      'calendarUsageConsent': true,
    });
    expect(bodyOf(env.requestsTo(_notification, method: 'PUT').single), {
      'notificationEnabled': true,
    });
    expect(env.requestsTo('/api/profile', method: 'PUT'), isEmpty);
    expect(find.text('保存しました'), findsOneWidget);
  });

  testWidgets('元の値に戻すと、保存は押せなくなる', (tester) async {
    await _pump(tester);
    await _tap(tester, 'settings-privacy-location');
    expect(_canSave(tester), isTrue);
    await _tap(tester, 'settings-privacy-location');
    expect(_canSave(tester), isFalse);
  });

  testWidgets('保存に失敗した区分は、下に理由を出して元の値に戻す。成功した区分はそのまま（IT-147）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-priority-saveMoney');
    await _tap(tester, 'settings-privacy-memo');
    env.failures[_privacy] = (_) =>
        errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗');
    await _tap(tester, 'settings-save');

    expect(find.text('テスト用の失敗'), findsOneWidget);
    expect(find.text('保存しました'), findsNothing);
    expect(_checked(tester, 'settings-privacy-memo'), isFalse);
    expect(_selected(tester), 'saveMoney');
    expect(env.profile['priorityCondition'], 'save_money');
    expect(_canSave(tester), isFalse);

    // やり直すと保存でき、エラーは消える
    await _tap(tester, 'settings-privacy-memo');
    await _tap(tester, 'settings-save');
    expect(find.text('テスト用の失敗'), findsNothing);
    expect(find.text('保存しました'), findsOneWidget);
    expect(env.privacySettings['memoUsageConsent'], isTrue);
    // 成功済みの区分は、送り直さない
    expect(env.requestsTo('/api/profile', method: 'PUT'), hasLength(1));
  });

  testWidgets('保存中は、ボタンを押しても二重に送らない', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'settings-notification');

    final reply = Completer<ResponseBody>();
    env.failures[_notification] = (_) => reply.future;
    final save = find.byKey(const Key('settings-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.tap(save);
    await tester.pump(const Duration(seconds: 1));
    expect(env.requestsTo(_notification, method: 'PUT'), hasLength(1));
    expect(_canSave(tester), isFalse);

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(find.text('テスト用の失敗'), findsOneWidget);
  });

  testWidgets('全端末ログアウト：確認して「はい」なら、API を呼んでログイン画面へ（IT-142）', (tester) async {
    final env = await _pump(tester);
    const path = '/api/account/logout-all';

    await _tap(tester, 'settings-logout-all');
    expect(find.text('すべての端末からログアウトしますか？'), findsOneWidget);
    await _answer(tester, 'いいえ');
    expect(env.requestsTo(path, method: 'POST'), isEmpty);
    expectScreen('アカウント・設定');

    await _tap(tester, 'settings-logout-all');
    await _answer(tester, 'はい');
    expect(env.requestsTo(path, method: 'POST'), hasLength(1));
    expectScreen('ログイン');
    expect(env.auth.signedInEmail, isNull);
  });

  testWidgets('全端末ログアウトに失敗したら、理由を出してログイン中のままにする', (tester) async {
    final env = await _pump(tester);
    env.failures['/api/account/logout-all'] = (_) =>
        errorResponse(502, 'EXTERNAL_SERVICE_ERROR', '外部サービスの呼び出しに失敗しました');

    await _tap(tester, 'settings-logout-all');
    await _answer(tester, 'はい');
    expect(find.text('外部サービスの呼び出しに失敗しました'), findsOneWidget);
    expectScreen('アカウント・設定');
    expect(env.auth.signedInEmail, testEmail);
  });

  testWidgets('退会：「いいえ」なら何もしない（IT-144）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-delete-account');
    expect(find.text('本当に退会しますか？この操作は取り消せません'), findsOneWidget);
    await _answer(tester, 'いいえ');
    expect(env.requestsTo('/api/account', method: 'DELETE'), isEmpty);
    expectScreen('アカウント・設定');
  });

  testWidgets('退会：「はい」なら、API を呼んでログイン画面へ（IT-143）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-delete-account');
    await _answer(tester, 'はい');
    expect(env.requestsTo('/api/account', method: 'DELETE'), hasLength(1));
    // 退会だけ、応答が始まるまでの待ちを延ばす（サーバが取り消しを最大 10 秒待つ）。ほかは既定のまま
    expect(
      env.requestsTo('/api/account', method: 'DELETE').single.connectTimeout,
      apiRevokeConnectTimeout,
    );
    expect(
      env.requestsTo('/api/profile').first.connectTimeout,
      apiConnectTimeout,
    );
    expectScreen('ログイン');
    expect(find.text('退会しました'), findsOneWidget);
    expect(env.auth.signedInEmail, isNull);
  });

  testWidgets('退会に失敗したら、やり直しを促してログイン中のままにする', (tester) async {
    final env = await _pump(tester);
    env.failures['/api/account'] = (_) =>
        errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗');

    await _tap(tester, 'settings-delete-account');
    await _answer(tester, 'はい');
    expect(find.text('退会を完了できませんでした。もう一度お試しください'), findsOneWidget);
    expectScreen('アカウント・設定');

    // 知らせが消えてから、もう一度押すと退会できる
    await tester.pump(const Duration(seconds: 5));
    await tester.pumpAndSettle();
    await _tap(tester, 'settings-delete-account');
    await _answer(tester, 'はい');
    expectScreen('ログイン');
  });

  testWidgets('退会でログインが切れていたら（401）、やり直し方を出してログイン画面へ', (tester) async {
    final env = await _pump(tester);
    env.failures['/api/account'] = (_) =>
        errorResponse(401, 'UNAUTHORIZED', '認証が必要です');

    await _tap(tester, 'settings-delete-account');
    await _answer(tester, 'はい');
    expectScreen('ログイン');
    expect(
      find.text('ログインの有効期限が切れたため、退会できませんでした。ログインし直して、もう一度お試しください'),
      findsOneWidget,
    );
    expect(find.text('退会しました'), findsNothing);
  });

  testWidgets('全端末ログアウトでログインが切れていたら（401）、何も出さずにログイン画面へ', (tester) async {
    final env = await _pump(tester);
    env.failures['/api/account/logout-all'] = (_) =>
        errorResponse(401, 'UNAUTHORIZED', '認証が必要です');

    await _tap(tester, 'settings-logout-all');
    await _answer(tester, 'はい');
    expectScreen('ログイン');
    expect(find.byType(SnackBar), findsNothing);
  });

  testWidgets('プロファイル編集へ移れる。この端末だけのログアウトもできる', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'settings-profile-edit');
    expectScreen('プロファイル編集');
    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();

    await _tap(tester, 'settings-logout');
    expectScreen('ログイン');
    expect(env.requestsTo('/api/account/logout-all', method: 'POST'), isEmpty);
  });

  testWidgets('取得に失敗したら、エラーと再試行を出す', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) => env.failures[_points] = (options) =>
          throw DioException.connectionError(
            requestOptions: options,
            reason: 'テスト用の通信エラー',
          ),
    );

    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    expect(find.byKey(const Key('settings-save')), findsNothing);

    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('settings-save')), findsOneWidget);
    expect(env.requestsTo(_points), hasLength(2));
  });

  testWidgets('Web 幅（1280）でも、はみ出さない', (tester) async {
    await _pump(tester, width: 1280);
    expect(tester.takeException(), isNull);
    expectScreen('アカウント・設定');
  });
}
