import 'package:ai_schedule_app/auth/auth_service.dart';
import 'package:ai_schedule_app/auth/mock_auth_service.dart';
import 'package:ai_schedule_app/auth/session_controller.dart';
import 'package:ai_schedule_app/config/app_config.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('どのメールアドレスでもログインでき、サーバのモックが通すトークンになる', () async {
    final auth = MockAuthService();
    expect(await auth.isSignedIn(), isFalse);
    expect(await auth.getAccessToken(), isNull);

    final outcome = await auth.signIn(
      email: 'a.b+c@example.com',
      password: 'Password1',
    );
    expect(outcome, SignInOutcome.signedIn);
    expect(
      await auth.getAccessToken(),
      matches(RegExp(r'^mock-a-b-c-example-com-[0-9a-f]{16}$')),
    );
    // 別のインスタンス（再読み込み後）でもログインが続く
    expect(await MockAuthService().isSignedIn(), isTrue);

    await auth.signOut();
    expect(await auth.isSignedIn(), isFalse);
    expect(await auth.getAccessToken(), isNull);
  });

  test('メールアドレスの変更は、何もせずに成功する（利用者は変わらない）', () async {
    final auth = MockAuthService();
    await auth.signIn(email: 'a@example.com', password: 'Password1');
    final token = await auth.getAccessToken();
    await auth.requestEmailChange(email: 'b@example.com');
    await auth.confirmEmailChange(code: '000000');
    expect(await auth.getAccessToken(), token);
  });

  test('トークンは、メールアドレスごとに決まる。記号だけが違っても別になり、長くても64文字に収まる', () {
    const token = MockAuthService.mockToken;
    expect(token('a.b@example.com'), token('a.b@example.com'));
    expect(token('a.b@example.com'), isNot(token('a+b@example.com')));
    final long = token('${'a' * 200}@example.com');
    expect(long.length, lessThanOrEqualTo(64));
    expect(long, matches(RegExp(r'^mock-[A-Za-z0-9-]+$')));
  });

  test('モックの認証は local だけ。ほかの環境のビルドでは使えない', () {
    expect(authServiceFor(AppEnv.local, mock: true), isA<MockAuthService>());
    expect(
      authServiceFor(AppEnv.local, mock: false),
      isNot(isA<MockAuthService>()),
    );
    for (final env in AppEnv.values.where((e) => e != AppEnv.local)) {
      expect(() => authServiceFor(env, mock: true), throwsStateError);
    }
  });
}
