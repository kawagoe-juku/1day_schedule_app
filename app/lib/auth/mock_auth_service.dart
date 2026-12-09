import 'package:shared_preferences/shared_preferences.dart';

import 'auth_service.dart';

/// 手元での確認用の認証（`--dart-define=MOCK_AUTH=true`。Cognito を使わない）。
///
/// どのメールアドレス・パスワードでもログインできる。サーバは `MOCK_EXTERNAL=true` で起動しておく
/// （`mock-` で始まるトークンを通す）。メールアドレスが違えば、別の利用者になる。
class MockAuthService implements AuthService {
  static const _key = 'mockAuth.email';

  Future<String?> _email() async =>
      (await SharedPreferences.getInstance()).getString(_key);

  @override
  Future<void> initialize(AuthSettings config) async {}

  @override
  Future<bool> isSignedIn() async => await _email() != null;

  @override
  Future<String?> getAccessToken() async {
    final email = await _email();
    return email == null
        ? null
        : 'mock-${email.replaceAll(RegExp('[^A-Za-z0-9]'), '-')}';
  }

  @override
  Future<SignInOutcome> signIn({
    required String email,
    required String password,
  }) async {
    await (await SharedPreferences.getInstance()).setString(_key, email);
    return SignInOutcome.signedIn;
  }

  @override
  Future<void> signOut() async {
    await (await SharedPreferences.getInstance()).remove(_key);
  }

  @override
  Future<void> signUp({
    required String email,
    required String password,
  }) async {}

  @override
  Future<void> confirmSignUp({
    required String email,
    required String code,
  }) async {}

  @override
  Future<void> resendSignUpCode({required String email}) async {}

  @override
  Future<void> requestPasswordReset({required String email}) async {}

  @override
  Future<void> confirmPasswordReset({
    required String email,
    required String code,
    required String newPassword,
  }) async {}
}
