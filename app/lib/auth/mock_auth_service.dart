import 'dart:convert';

import 'package:crypto/crypto.dart';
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
    return email == null ? null : mockToken(email);
  }

  /// メールアドレスごとのトークン（＝サーバでの利用者の ID。64文字まで）。
  ///
  /// 読める部分（英数字以外は `-`、24文字まで）だけでは `a.b@…` と `a+b@…` が同じになるので、
  /// メールアドレス全体のハッシュの先頭を付けて見分ける。
  static String mockToken(String email) {
    final readable = email.replaceAll(RegExp('[^A-Za-z0-9]'), '-');
    final hash = sha256.convert(utf8.encode(email)).toString();
    return 'mock-${readable.substring(0, readable.length.clamp(0, 24))}'
        '-${hash.substring(0, 16)}';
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

  // メールアドレスは変えない（変えると、別の利用者のトークンになる）。確認コードは何でも通る
  @override
  Future<void> requestEmailChange({required String email}) async {}

  @override
  Future<void> resendEmailChangeCode() async {}

  @override
  Future<void> confirmEmailChange({required String code}) async {}
}
