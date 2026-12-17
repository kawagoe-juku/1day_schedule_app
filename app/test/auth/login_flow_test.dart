import 'dart:async';

import 'package:ai_schedule_app/api/api_client.dart';
import 'package:ai_schedule_app/api/api_exception.dart';
import 'package:ai_schedule_app/auth/auth_service.dart';
import 'package:ai_schedule_app/auth/session_controller.dart';
import 'package:ai_schedule_app/routing/app_router.dart';
import 'package:ai_schedule_app/widgets/app_frame.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import '../api/fake_http_adapter.dart';
import '../helpers.dart';
import 'fake_auth_service.dart';

const _newEmail = 'new@example.com';

/// 未ログインで起動する（登録済みの利用者が1人いる）。
Future<TestEnvironment> _pumpSignedOut(
  WidgetTester tester, {
  bool onboardingCompleted = true,
}) => pumpApp(
  tester,
  env: TestEnvironment()
    ..addUser()
    ..onboardingCompleted = onboardingCompleted,
);

Future<void> _selectTab(WidgetTester tester, String label) async {
  await tester.tap(find.text(label).first);
  await tester.pumpAndSettle();
}

Future<void> _fill(WidgetTester tester, String email, String password) async {
  await enter(tester, 'auth-email', email);
  await enter(tester, 'auth-password', password);
}

void main() {
  group('未ログイン時の画面制御', () {
    testWidgets('未ログインならログイン画面を出す', (tester) async {
      final env = await _pumpSignedOut(tester);

      expectScreen('ログイン');
      expect(env.auth.settings?.userPoolId, 'ap-northeast-1_TestPool1');
    });

    testWidgets('未ログインでほかの画面を開こうとしても、ログイン画面になる', (tester) async {
      await _pumpSignedOut(tester);

      ProviderScope.containerOf(tester.element(find.byType(AppFrame)))
          .read(routerProvider)
          .go(AppRoutes.routines);
      await tester.pumpAndSettle();

      expectScreen('ログイン');
    });

    test('行き先の決め方', () {
      const signedOut = SessionSignedOut();
      const onboarding = SessionSignedIn(onboardingCompleted: false);
      const ready = SessionSignedIn(onboardingCompleted: true);
      String? go(SessionState session, String location) =>
          redirectFor(session, Uri.parse(location));

      // 未ログイン：ログイン画面へ。元の場所を覚えておく
      expect(go(signedOut, '/'), '/login?from=%2F');
      expect(go(signedOut, '/login'), isNull);
      expect(go(const SessionLoading(), '/memos'), '/login?from=%2Fmemos');
      expect(
        go(const SessionUnavailable(), '/plans/12?tab=map'),
        '/login?from=%2Fplans%2F12%3Ftab%3Dmap',
      );

      // 初回設定が済んでいない：初回設定へ。覚えている戻り先は引き継ぐ
      expect(go(onboarding, '/'), '/onboarding?from=%2F');
      expect(
        go(onboarding, '/login?from=%2Fmemos'),
        '/onboarding?from=%2Fmemos',
      );
      expect(go(onboarding, '/login'), '/onboarding');
      expect(go(onboarding, '/onboarding'), isNull);

      // ログイン済み：ログイン画面・初回設定からは、元の場所（無ければホーム）へ
      expect(go(ready, '/login'), '/');
      expect(go(ready, '/onboarding'), '/');
      expect(
        go(ready, '/login?from=%2Fsettings%2Fprofile'),
        '/settings/profile',
      );
      expect(go(ready, '/onboarding?from=%2Fmemos'), '/memos');
      expect(go(ready, '/settings/profile'), isNull);
    });

    test('戻り先には、アプリの中のパスだけを使う（外部の URL には送らない）', () {
      const ready = SessionSignedIn(onboardingCompleted: true);
      for (final from in [
        'https://evil.example/',
        '//evil.example/',
        'javascript:alert(1)',
        'memos',
        '/login',
        '/onboarding',
      ]) {
        final location = Uri(path: '/login', queryParameters: {'from': from});
        expect(redirectFor(ready, location), '/', reason: from);
      }
    });

    testWidgets('ログイン済みで再読み込みしても、開いていた画面に戻る', (tester) async {
      await pumpApp(tester, initialLocation: '/settings/profile');

      expectScreen('プロファイル編集');
      expect(currentLocation(tester), '/settings/profile');
    });

    testWidgets('未ログインで開いた画面には、ログイン後に進む', (tester) async {
      await pumpApp(
        tester,
        env: TestEnvironment()..addUser(),
        initialLocation: '/memos',
      );
      expectScreen('ログイン');

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      expectScreen('メモ・買い物リスト');
    });
  });

  group('サインイン', () {
    testWidgets('IT-010 初回設定が済んでいればホームへ進み、API に JWT が付く', (tester) async {
      final env = await _pumpSignedOut(tester);

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      expectScreen('ホーム');
      final profileRequest = env.server.requests.lastWhere(
        (request) => request.uri.path == '/api/profile',
      );
      expect(
        profileRequest.headers['Authorization'],
        'Bearer token-$testEmail',
      );
    });

    testWidgets('IT-011 初回設定が済んでいなければ初回設定へ進む', (tester) async {
      await _pumpSignedOut(tester, onboardingCompleted: false);

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      expectScreen('初回設定');
    });

    testWidgets('IT-012・013 パスワード誤り・未登録メールは入力欄の下にエラーを出し、何度でもやり直せる', (
      tester,
    ) async {
      final env = await _pumpSignedOut(tester);

      for (var i = 0; i < 6; i++) {
        await _fill(tester, testEmail, 'WrongPassword1');
        await tapKey(tester, 'auth-submit');
        expect(find.text('メールアドレスまたはパスワードが正しくありません'), findsOneWidget);
      }
      await _fill(tester, 'nobody@example.com', testPassword);
      await tapKey(tester, 'auth-submit');
      expect(find.text('メールアドレスまたはパスワードが正しくありません'), findsOneWidget);
      expectScreen('ログイン');

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');
      expectScreen('ホーム');
      expect(env.auth.calls.where((c) => c.startsWith('signIn')), hasLength(8));
    });

    testWidgets('IT-009 未入力・メール形式の誤りは、通信せずにその場でエラーにする', (tester) async {
      final env = await _pumpSignedOut(tester);

      await tapKey(tester, 'auth-submit');
      expect(find.text('メールアドレスを入力してください'), findsOneWidget);
      expect(find.text('パスワードを入力してください'), findsOneWidget);

      for (final email in ['user@', 'userexample.com']) {
        await _fill(tester, email, testPassword);
        await tapKey(tester, 'auth-submit');
        expect(find.text('メールアドレスの形式が正しくありません'), findsOneWidget);
      }
      expect(env.auth.calls, isEmpty);
    });

    testWidgets('IT-014 確認コードが未入力の利用者は、コードの入力へ進み、確認後にログインできる', (tester) async {
      final env = TestEnvironment()..onboardingCompleted = false;
      env.auth.addUser(_newEmail, testPassword, confirmed: false);
      await pumpApp(tester, env: env);

      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');
      expect(find.byKey(const Key('auth-code')), findsOneWidget);

      await enter(tester, 'auth-code', FakeAuthService.validCode);
      await tapKey(tester, 'auth-submit');
      expectScreen('初回設定');
    });

    testWidgets('IT-015 タブで入力フォームとボタンの表記が切り替わる', (tester) async {
      await _pumpSignedOut(tester);

      expect(find.widgetWithText(FilledButton, 'サインイン'), findsOneWidget);
      expect(find.text('パスワードを忘れた場合'), findsOneWidget);

      await _selectTab(tester, 'サインアップ');
      expect(find.widgetWithText(FilledButton, 'サインアップ'), findsOneWidget);
      expect(find.text('パスワードを忘れた場合'), findsNothing);

      await _selectTab(tester, 'サインイン');
      expect(find.widgetWithText(FilledButton, 'サインイン'), findsOneWidget);
    });
  });

  group('サインアップ', () {
    Future<TestEnvironment> start(WidgetTester tester) async {
      final env = await _pumpSignedOut(tester, onboardingCompleted: false);
      await _selectTab(tester, 'サインアップ');
      return env;
    }

    testWidgets('IT-001・002 サインアップすると確認コードの欄が出て、正しいコードで初回設定へ進む', (
      tester,
    ) async {
      final env = await start(tester);

      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');
      expect(find.byKey(const Key('auth-code')), findsOneWidget);
      expect(env.auth.users[_newEmail]?.confirmed, isFalse);

      await enter(tester, 'auth-code', FakeAuthService.validCode);
      await tapKey(tester, 'auth-submit');

      expect(env.auth.users[_newEmail]?.confirmed, isTrue);
      expectScreen('初回設定');
    });

    testWidgets('IT-003 確認コードが違えば、欄の下にエラーを出し、有効にしない', (tester) async {
      final env = await start(tester);
      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      await enter(tester, 'auth-code', '000000');
      await tapKey(tester, 'auth-submit');

      expect(find.text('確認コードが正しくありません'), findsOneWidget);
      expect(env.auth.users[_newEmail]?.confirmed, isFalse);
      expectScreen('ログイン');
    });

    testWidgets('IT-004 期限切れのコードはエラーにし、再送したコードで有効にできる', (tester) async {
      final env = await start(tester);
      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      env.auth.failNext = AuthFailureKind.codeExpired;
      await enter(tester, 'auth-code', FakeAuthService.validCode);
      await tapKey(tester, 'auth-submit');
      expect(find.textContaining('有効期限が切れています'), findsOneWidget);

      await tester.tap(find.text('確認コードを再送'));
      await tester.pumpAndSettle();
      expect(env.auth.calls, contains('resendSignUpCode:$_newEmail'));
      expect(find.text('確認コードを送り直しました'), findsOneWidget);

      await tapKey(tester, 'auth-submit');
      expectScreen('初回設定');
    });

    testWidgets('確認は成功し、続くサインインだけ失敗したら、サインインからやり直せる', (tester) async {
      final env = await start(tester);
      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      env.auth.failOn['signIn'] = AuthFailureKind.network;
      await enter(tester, 'auth-code', FakeAuthService.validCode);
      await tapKey(tester, 'auth-submit');

      // 確認は済んでいるので、コードの入力には戻さない
      expect(env.auth.users[_newEmail]?.confirmed, isTrue);
      expect(find.byKey(const Key('auth-code')), findsNothing);
      expect(find.widgetWithText(FilledButton, 'サインイン'), findsOneWidget);
      expect(find.textContaining('メールアドレスの確認が完了しました'), findsOneWidget);
      expect(find.textContaining('通信できませんでした'), findsOneWidget);

      // 入力はそのまま残っていて、もう一度押すだけでログインできる
      await tapKey(tester, 'auth-submit');
      expectScreen('初回設定');
      expect(
        env.auth.calls.where((c) => c.startsWith('confirmSignUp')),
        hasLength(1),
      );
    });

    testWidgets('IT-005 確認コードの形式が違えば、通信せずにエラーにする', (tester) async {
      final env = await start(tester);
      await _fill(tester, _newEmail, testPassword);
      await tapKey(tester, 'auth-submit');

      for (final code in ['12345', '12a456']) {
        await enter(tester, 'auth-code', code);
        await tapKey(tester, 'auth-submit');
        expect(find.text('確認コードは6桁の数字で入力してください'), findsOneWidget);
      }
      expect(
        env.auth.calls.where((c) => c.startsWith('confirmSignUp')),
        isEmpty,
      );
    });

    testWidgets('IT-006 登録済みのメールアドレスは、メールアドレスの下にエラーを出す', (tester) async {
      await start(tester);

      await _fill(tester, testEmail, 'Another1Password');
      await tapKey(tester, 'auth-submit');

      expect(find.text('このメールアドレスは登録済みです'), findsOneWidget);
      expect(find.byKey(const Key('auth-code')), findsNothing);
    });

    testWidgets('IT-007・008 パスワードが決まりを満たさなければ、通信せずにエラーにする', (tester) async {
      final env = await start(tester);

      // 7文字／大文字なし／数字なし
      for (final password in ['Abcde1x', 'password1', 'Passwordx']) {
        await _fill(tester, _newEmail, password);
        await tapKey(tester, 'auth-submit');
        expect(
          find.text(passwordPolicyMessage),
          findsOneWidget,
          reason: password,
        );
      }
      expect(env.auth.calls, isEmpty);
    });
  });

  group('パスワードリセット', () {
    Future<TestEnvironment> open(WidgetTester tester) async {
      final env = await _pumpSignedOut(tester);
      await tester.tap(find.text('パスワードを忘れた場合'));
      await tester.pumpAndSettle();
      return env;
    }

    testWidgets('IT-020・024・026 3ステップで完了し、新しいパスワードだけでログインできる', (tester) async {
      final env = await open(tester);
      expect(find.text('パスワードリセット'), findsOneWidget);
      expect(find.text('ステップ 1/3'), findsOneWidget);

      await enter(tester, 'reset-email', testEmail);
      await tapKey(tester, 'reset-next');
      expect(env.auth.calls, contains('requestPasswordReset:$testEmail'));
      expect(find.text('ステップ 2/3'), findsOneWidget);

      await enter(tester, 'reset-code', FakeAuthService.validCode);
      await tapKey(tester, 'reset-next');
      expect(find.text('ステップ 3/3'), findsOneWidget);
      expect(find.widgetWithText(FilledButton, '完了'), findsOneWidget);

      await enter(tester, 'reset-password', 'NewPassword2');
      await tapKey(tester, 'reset-next');

      expect(find.text('パスワードリセット'), findsNothing);
      expectScreen('ログイン');

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');
      expect(find.text('メールアドレスまたはパスワードが正しくありません'), findsOneWidget);

      await _fill(tester, testEmail, 'NewPassword2');
      await tapKey(tester, 'auth-submit');
      expectScreen('ホーム');
    });

    testWidgets('コードの送信中は入力欄を書き換えられず、確定には送信したメールアドレスを使う', (tester) async {
      final env = await open(tester);
      final hold = Completer<void>();
      env.auth.holdPasswordResetRequest = hold;

      await enter(tester, 'reset-email', testEmail);
      await tester.tap(find.byKey(const Key('reset-next')));
      await tester.pump();

      // 送信中：入力欄もボタンも使えない
      final field = tester.widget<TextField>(
        find.byKey(const Key('reset-email')),
      );
      expect(field.enabled, isFalse);
      expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('reset-next')))
            .onPressed,
        isNull,
      );

      hold.complete();
      await tester.pumpAndSettle();
      await enter(tester, 'reset-code', FakeAuthService.validCode);
      await tapKey(tester, 'reset-next');
      await enter(tester, 'reset-password', 'NewPassword2');
      await tapKey(tester, 'reset-next');

      expect(
        env.auth.calls,
        contains(
          'confirmPasswordReset:$testEmail:${FakeAuthService.validCode}',
        ),
      );
      expect(env.auth.users[testEmail]?.password, 'NewPassword2');
    });

    testWidgets('IT-021 メール形式が違えば、ステップ2へ進まない', (tester) async {
      final env = await open(tester);

      await enter(tester, 'reset-email', 'user@');
      await tapKey(tester, 'reset-next');

      expect(find.text('メールアドレスの形式が正しくありません'), findsOneWidget);
      expect(find.text('ステップ 1/3'), findsOneWidget);
      expect(env.auth.calls, isEmpty);
    });

    testWidgets('IT-022 確認コードが違えば、エラーを出してパスワードを変えない', (tester) async {
      final env = await open(tester);
      await enter(tester, 'reset-email', testEmail);
      await tapKey(tester, 'reset-next');
      await enter(tester, 'reset-code', '000000');
      await tapKey(tester, 'reset-next');
      await enter(tester, 'reset-password', 'NewPassword2');
      await tapKey(tester, 'reset-next');

      expect(find.text('確認コードが正しくありません'), findsOneWidget);
      expect(find.text('ステップ 2/3'), findsOneWidget);
      expect(env.auth.users[testEmail]?.password, testPassword);
    });

    testWidgets('IT-023 新しいパスワードが決まりを満たさなければ、完了しない', (tester) async {
      final env = await open(tester);
      await enter(tester, 'reset-email', testEmail);
      await tapKey(tester, 'reset-next');
      await enter(tester, 'reset-code', FakeAuthService.validCode);
      await tapKey(tester, 'reset-next');

      await enter(tester, 'reset-password', 'Abcde1x');
      await tapKey(tester, 'reset-next');

      expect(find.text(passwordPolicyMessage), findsOneWidget);
      expect(find.text('ステップ 3/3'), findsOneWidget);
      expect(
        env.auth.calls.where((c) => c.startsWith('confirmPasswordReset')),
        isEmpty,
      );
    });

    for (final step in [1, 2, 3]) {
      testWidgets('IT-025 ステップ$stepでキャンセルすると閉じ、パスワードは変わらない', (tester) async {
        final env = await open(tester);
        if (step >= 2) {
          await enter(tester, 'reset-email', testEmail);
          await tapKey(tester, 'reset-next');
        }
        if (step >= 3) {
          await enter(tester, 'reset-code', FakeAuthService.validCode);
          await tapKey(tester, 'reset-next');
          await enter(tester, 'reset-password', 'NewPassword2');
        }
        expect(find.text('ステップ $step/3'), findsOneWidget);

        await tester.tap(find.text('キャンセル'));
        await tester.pumpAndSettle();

        expect(find.text('パスワードリセット'), findsNothing);
        expectScreen('ログイン');
        expect(env.auth.users[testEmail]?.password, testPassword);
        expect(
          env.auth.calls.where((c) => c.startsWith('confirmPasswordReset')),
          isEmpty,
        );
      });
    }
  });

  group('セッション', () {
    testWidgets('IT-018 ログイン情報が残っていれば、再ログインなしでホームを出す', (tester) async {
      final env = await pumpApp(tester);

      expectScreen('ホーム');
      expect(env.auth.calls, isEmpty);
    });

    testWidgets('IT-017 無操作のまま24時間たっていたら、起動時にログアウトしてログイン画面を出す', (tester) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.activity.value = env.now.subtract(sessionIdleTimeout);
      await pumpApp(tester, env: env);

      expectScreen('ログイン');
      expect(env.auth.signedInEmail, isNull);
    });

    testWidgets('IT-017 画面を開いたまま24時間たつと、次の API 呼び出しでログアウトする', (tester) async {
      final env = await pumpApp(tester);
      final api = containerOf(tester).read(apiProvider);

      env.now = env.now.add(const Duration(hours: 23, minutes: 59));
      await tester.runAsync(api.profile.getProfile);
      expect(env.server.requests.last.headers['Authorization'], isNotNull);
      await tester.pumpAndSettle();
      expectScreen('ホーム');

      env.now = env.now.add(sessionIdleTimeout);
      final error = await tester.runAsync(
        () => api.profile.getProfile().then<Object?>(
          (_) => null,
          onError: (Object e) => e,
        ),
      );
      await tester.pumpAndSettle();

      // トークンを付けずに送られ、サーバに 401 で断られる
      expect(
        env.server.requests.last.headers,
        isNot(contains('Authorization')),
      );
      expect(ApiException.from(error!).kind, ApiErrorKind.unauthorized);
      expect(env.auth.signedInEmail, isNull);
      expectScreen('ログイン');
    });

    testWidgets('記録が無いときは、無操作の打ち切りをしない（ログインの有効期限に任せる）', (tester) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      await pumpApp(tester, env: env);

      expectScreen('ホーム');
      expect(env.activity.value, env.now);
    });

    testWidgets('利用中に API が 401 を返したら、ログアウトしてログイン画面へ戻す', (tester) async {
      final env = await pumpApp(tester);
      await tapButton(tester, 'メモ');

      // 全端末ログアウト・退会などで、サーバがトークンを受け付けなくなった
      env.profileFailureStatus = 401;
      await tester.runAsync(
        () =>
            containerOf(tester)
                .read(apiProvider)
                .profile
                .getProfile()
                .then<void>((_) {}, onError: (Object _) {}),
      );
      await tester.pumpAndSettle();

      expect(env.auth.signedInEmail, isNull);
      expectScreen('ログイン');
    });

    testWidgets('利用中にログインの有効期限が切れたら、次の API 呼び出しでログイン画面へ戻す', (tester) async {
      final env = await pumpApp(tester);

      env.auth.sessionExpired = true;
      await tester.runAsync(
        () =>
            containerOf(tester)
                .read(apiProvider)
                .profile
                .getProfile()
                .then<void>((_) {}, onError: (Object _) {}),
      );
      await tester.pumpAndSettle();

      expect(env.auth.calls, contains('signOut'));
      expectScreen('ログイン');
    });

    testWidgets('起動時にトークンの更新が一時的に失敗しても、ログアウトさせずに再試行できる', (tester) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.auth.tokenFailure = AuthFailureKind.network;
      await pumpApp(tester, env: env);

      expect(find.text('取得に失敗しました'), findsOneWidget);
      expect(env.auth.signedInEmail, testEmail);
      expect(env.auth.calls, isNot(contains('signOut')));

      env.auth.tokenFailure = null;
      await tester.tap(find.text('再試行'));
      await tester.pumpAndSettle();
      expectScreen('ホーム');
    });

    testWidgets('起動時にログインの有効期限が切れていたら、ログイン画面を出す', (tester) async {
      final env = TestEnvironment()..addUser(signedIn: true);
      env.auth.sessionExpired = true;
      // isSignedIn は端末の情報だけを見るので true のまま。トークンを取るときに切れていると分かる
      await pumpApp(tester, env: env);

      expectScreen('ログイン');
      expect(find.byKey(const Key('auth-email')), findsOneWidget);
    });

    testWidgets('起動時にサーバがトークンを受け付けなければ、ログアウトしてログイン画面を出す', (tester) async {
      final env = TestEnvironment()
        ..addUser(signedIn: true)
        ..profileFailureStatus = 401;
      await pumpApp(tester, env: env);

      expect(env.auth.signedInEmail, isNull);
      expect(find.byKey(const Key('auth-email')), findsOneWidget);
      // 401 は、やり直さない
      expect(env.requestsTo('/api/profile'), hasLength(1));
    });

    group('起動時のプロファイル取得の自動のやり直し', () {
      const waiting = '準備中です。しばらくお待ちください';

      /// プロファイルの取得が 500 になる状態で起動し、最初の失敗のあとの「準備中」まで進める。
      Future<TestEnvironment> startFailing(WidgetTester tester) async {
        final env = TestEnvironment()
          ..addUser(signedIn: true)
          ..profileFailureStatus = 500;
        await pumpApp(tester, env: env, settle: false);
        await tester.pump(const Duration(milliseconds: 100));
        expect(find.text(waiting), findsOneWidget);
        expect(find.text('取得に失敗しました'), findsNothing);
        expect(env.requestsTo('/api/profile'), hasLength(1));
        return env;
      }

      testWidgets('一時的な失敗のあとに成功すれば、エラーを出さずにホームへ進む', (tester) async {
        final env = await startFailing(tester);

        // 2回目も失敗し、3回目で成功する
        await tester.pump(profileRetryDelays[0]);
        await tester.pump(const Duration(milliseconds: 100));
        expect(env.requestsTo('/api/profile'), hasLength(2));
        expect(find.text(waiting), findsOneWidget);
        env.profileFailureStatus = null;
        await tester.pump(profileRetryDelays[1]);
        await tester.pumpAndSettle();
        expectScreen('ホーム');
        expect(env.requestsTo('/api/profile'), hasLength(3));
      });

      testWidgets('やり直しが尽きたら、エラーと再試行ボタンを出す', (tester) async {
        final env = await startFailing(tester);
        await tester.pumpAndSettle();
        expect(find.text('取得に失敗しました'), findsOneWidget);
        expect(find.text(waiting), findsNothing);
        expect(
          env.requestsTo('/api/profile'),
          hasLength(profileRetryDelays.length + 1),
        );

        // 再試行ボタンで、はじめからやり直す
        env.profileFailureStatus = null;
        await tester.tap(find.text('再試行'));
        await tester.pumpAndSettle();
        expectScreen('ホーム');
      });

      testWidgets('やり直しの途中で 401 になったら、すぐログアウトする', (tester) async {
        final env = await startFailing(tester);
        env.profileFailureStatus = 401;
        await tester.pump(profileRetryDelays[0]);
        await tester.pumpAndSettle();
        expect(env.auth.signedInEmail, isNull);
        expect(find.byKey(const Key('auth-email')), findsOneWidget);
        expect(env.requestsTo('/api/profile'), hasLength(2));
      });

      /// プロファイルの取得の最初の1回だけを [failure] にして起動し、そのあとの画面を確かめる。
      Future<TestEnvironment> startWith(
        WidgetTester tester,
        FutureOr<ResponseBody> Function(RequestOptions) failure,
      ) async {
        final env = TestEnvironment()..addUser(signedIn: true);
        env.failures['/api/profile'] = failure;
        await pumpApp(tester, env: env, settle: false);
        await tester.pump(const Duration(milliseconds: 100));
        return env;
      }

      final temporary =
          <String, FutureOr<ResponseBody> Function(RequestOptions)>{
            // 止まっていた DB の再開待ちで実際に起きる形（画面が 10 秒で打ち切る）
            '時間切れ': (r) => throw DioException.connectionTimeout(
              timeout: const Duration(seconds: 10),
              requestOptions: r,
            ),
            '通信不能': (r) => throw DioException.connectionError(
              requestOptions: r,
              reason: 'テスト用の通信エラー',
            ),
            // サーバが認証基盤（Cognito）につながらなかった
            '外部サービスの失敗（502）': (_) =>
                errorResponse(502, 'EXTERNAL_SERVICE_ERROR', 'テスト用の失敗'),
          };
      for (final MapEntry(key: name, value: failure) in temporary.entries) {
        testWidgets('$nameのあとも、自動でやり直してホームへ進む', (tester) async {
          final env = await startWith(tester, failure);
          expect(find.text(waiting), findsOneWidget);
          await tester.pumpAndSettle();
          expectScreen('ホーム');
          expect(env.requestsTo('/api/profile'), hasLength(2));
        });
      }

      testWidgets('401 以外の 4xx では、やり直さずに再試行ボタンを出す', (tester) async {
        final env = await startWith(
          tester,
          (_) => errorResponse(404, 'NOT_FOUND', 'テスト用の失敗'),
        );
        await tester.pump(const Duration(minutes: 2));
        expect(find.text('取得に失敗しました'), findsOneWidget);
        expect(env.requestsTo('/api/profile'), hasLength(1));
      });

      testWidgets('トークンの更新の一時的な失敗では、やり直さずに再試行ボタンを出す', (tester) async {
        final env = TestEnvironment()..addUser(signedIn: true);
        env.auth.tokenFailure = AuthFailureKind.network;
        await pumpApp(tester, env: env);
        env.auth.tokenFailure = null;
        await tester.pump(const Duration(minutes: 2));
        expect(find.text('取得に失敗しました'), findsOneWidget);
        expect(env.requestsTo('/api/profile'), isEmpty);
      });

      testWidgets('やり直しを待つ間に無操作の上限を超えたら、時刻を書き直さずにログアウトする', (tester) async {
        final env = await startFailing(tester);
        final start = env.now;
        // 待ちの間に端末が休止し、24時間後に戻った
        env.now = start.add(sessionIdleTimeout);
        env.profileFailureStatus = null;
        await tester.pump(profileRetryDelays[0]);
        await tester.pumpAndSettle();
        expect(env.auth.signedInEmail, isNull);
        expect(find.byKey(const Key('auth-email')), findsOneWidget);
        expect(env.requestsTo('/api/profile'), hasLength(1));
      });

      testWidgets('取得の応答を待つ最中にログアウトしたら、あとから届いた応答で状態を書き換えない', (tester) async {
        final response = Completer<ResponseBody>();
        final env = await startWith(tester, (_) => response.future);
        await containerOf(tester)
            .read(sessionControllerProvider.notifier)
            .signOut();
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('auth-email')), findsOneWidget);

        response.complete(
          FakeHttpAdapter.jsonResponse(200, {
            'email': testEmail,
            'onboardingCompleted': true,
          }),
        );
        await tester.pump(const Duration(minutes: 2));
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('auth-email')), findsOneWidget);
        expect(
          containerOf(tester).read(sessionControllerProvider),
          isA<SessionSignedOut>(),
        );
        expect(env.requestsTo('/api/profile'), hasLength(1));
      });

      testWidgets('サインイン直後は、古い時刻が残っていても無操作の判定でログアウトしない', (tester) async {
        final env = TestEnvironment()..addUser();
        await pumpApp(tester, env: env);
        // 消し残った古い時刻があっても、サインインで消してから入る
        env.activity.value = env.now.subtract(sessionIdleTimeout);
        await _fill(tester, testEmail, testPassword);
        await tapKey(tester, 'auth-submit');
        expectScreen('ホーム');
      });

      testWidgets('やり直しの途中でログアウトしたら、やり直しを止める', (tester) async {
        final env = await startFailing(tester);
        await containerOf(tester)
            .read(sessionControllerProvider.notifier)
            .signOut();
        await tester.pumpAndSettle();
        expect(find.byKey(const Key('auth-email')), findsOneWidget);

        // 残っていた待ちが、あとから取得したり状態を書き換えたりしない
        env.profileFailureStatus = null;
        await tester.pump(const Duration(minutes: 2));
        await tester.pumpAndSettle();
        expect(env.requestsTo('/api/profile'), hasLength(1));
        expect(find.byKey(const Key('auth-email')), findsOneWidget);
      });
    });

    testWidgets('サインイン直後にプロファイルを取得できなければ、再試行できる', (tester) async {
      final env = TestEnvironment()
        ..addUser()
        ..profileFailureStatus = 500;
      await pumpApp(tester, env: env);

      await _fill(tester, testEmail, testPassword);
      await tapKey(tester, 'auth-submit');
      expect(find.text('取得に失敗しました'), findsOneWidget);
      expect(env.auth.signedInEmail, testEmail);

      env.profileFailureStatus = null;
      await tester.tap(find.text('再試行'));
      await tester.pumpAndSettle();
      expectScreen('ホーム');
    });

    testWidgets('ログアウトの通信が失敗しても、ログイン画面へ戻る', (tester) async {
      final env = await pumpApp(tester);
      env.auth.failOn['signOut'] = AuthFailureKind.network;

      await tapButton(tester, '設定');
      await tapButton(tester, 'ログアウト');

      expectScreen('ログイン');
      expect(env.activity.value, isNull);
    });

    testWidgets('端末のログイン情報を消せなければ、ログアウトできなかったと知らせ、ログイン中のままにする', (tester) async {
      final env = await pumpApp(tester);
      env.auth.failOn['signOut'] = AuthFailureKind.signOutFailed;

      await tapButton(tester, '設定');
      await tapButton(tester, 'ログアウト');

      expect(find.text('ログアウトできませんでした。もう一度お試しください'), findsOneWidget);
      expectScreen('アカウント・設定');
      expect(env.auth.signedInEmail, testEmail);
      expect(env.activity.value, isNotNull);

      // もう一度押せば、ログアウトできる
      await tapButton(tester, 'ログアウト');
      expectScreen('ログイン');
    });

    testWidgets('ログインの打ち切り（401）では、端末の情報を消せなくてもログイン画面へ戻す', (tester) async {
      final env = await pumpApp(tester);
      env.auth.failOn['signOut'] = AuthFailureKind.signOutFailed;
      env.profileFailureStatus = 401;

      await tester.runAsync(
        () =>
            containerOf(tester)
                .read(apiProvider)
                .profile
                .getProfile()
                .then<void>((_) {}, onError: (Object _) {}),
      );
      await tester.pumpAndSettle();

      expectScreen('ログイン');
    });

    testWidgets('初回設定が終わったことを反映すると、ホームへ進む', (tester) async {
      final env = TestEnvironment()
        ..addUser(signedIn: true)
        ..onboardingCompleted = false;
      await pumpApp(tester, env: env);
      expectScreen('初回設定');

      containerOf(tester)
          .read(sessionControllerProvider.notifier)
          .markOnboardingCompleted();
      await tester.pumpAndSettle();

      expectScreen('ホーム');
    });

    testWidgets('設定を取得できなければ「取得に失敗しました」を出し、再試行できる', (tester) async {
      final env = TestEnvironment()
        ..addUser(signedIn: true)
        ..configUnavailable = true;
      await pumpApp(tester, env: env);

      expectScreen('ログイン');
      expect(find.text('取得に失敗しました'), findsOneWidget);

      env.configUnavailable = false;
      await tester.tap(find.text('再試行'));
      await tester.pumpAndSettle();
      expectScreen('ホーム');
    });

    testWidgets('ログアウトするとログイン画面へ戻る', (tester) async {
      final env = await pumpApp(tester);

      await tapButton(tester, '設定');
      await tapButton(tester, 'ログアウト');

      expectScreen('ログイン');
      expect(env.auth.signedInEmail, isNull);
      expect(env.activity.value, isNull);
    });
  });
}
