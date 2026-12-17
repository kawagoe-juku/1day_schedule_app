import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../config/app_config.dart';
import '../plans/plan_providers.dart';
import '../plans/plan_store.dart';
import 'amplify_auth_service.dart';
import 'auth_service.dart';
import 'mock_auth_service.dart';

/// 無操作でログインを打ち切るまでの時間（要件 3.3.1：無操作24時間）。
///
/// 「操作」は API の呼び出しで数える。最後の呼び出しからこの時間が過ぎていたら、
/// 次の起動時または次の API 呼び出しの前にログアウトする。
const sessionIdleTimeout = Duration(hours: 24);

/// 起動時・ログイン直後のプロファイルの取得が一時的な理由（サーバのエラー・時間切れ・通信不能・
/// サーバから認証基盤への接続失敗）で
/// 失敗したとき、自動でやり直すまでの待ち時間（順に使う。尽きたら [SessionUnavailable]）。
///
/// 止まっていた DB の再開（開発環境では 1 分ほど）を待てるよう、取得 6 回・合計 90 秒程度まで粘る
/// （ブラウザでは、応答が始まらない取得は 10 秒で打ち切られる。10 秒 × 6 回 ＋ 待ち 36 秒）。
const profileRetryDelays = [
  Duration(seconds: 3),
  Duration(seconds: 5),
  Duration(seconds: 8),
  Duration(seconds: 10),
  Duration(seconds: 10),
];

/// ログインの状態。
sealed class SessionState {
  const SessionState();
}

/// 起動直後やログイン直後で、状態を確かめている
class SessionLoading extends SessionState {
  const SessionLoading({this.retrying = false});

  /// プロファイルの取得に失敗し、自動でやり直している（「準備中」と伝える）
  final bool retrying;
}

/// 状態を確かめられなかった（通信できないなど）。[SessionController.retry] でやり直す
class SessionUnavailable extends SessionState {
  const SessionUnavailable();
}

class SessionSignedOut extends SessionState {
  const SessionSignedOut();
}

class SessionSignedIn extends SessionState {
  const SessionSignedIn({required this.onboardingCompleted});

  /// 初回設定（オンボーディング）が済んでいるか。済んでいなければ初回設定の画面へ送る
  final bool onboardingCompleted;
}

/// 最後に操作した時刻の保存先（ブラウザに残し、タブを閉じても引き継ぐ）。
abstract interface class ActivityStore {
  Future<DateTime?> read();
  Future<void> write(DateTime time);
  Future<void> clear();
}

class _PreferencesActivityStore implements ActivityStore {
  static const _key = 'session.lastActiveAt';

  @override
  Future<DateTime?> read() async {
    final millis = (await SharedPreferences.getInstance()).getInt(_key);
    return millis == null ? null : DateTime.fromMillisecondsSinceEpoch(millis);
  }

  @override
  Future<void> write(DateTime time) async {
    await (await SharedPreferences.getInstance()).setInt(
      _key,
      time.millisecondsSinceEpoch,
    );
  }

  @override
  Future<void> clear() async {
    await (await SharedPreferences.getInstance()).remove(_key);
  }
}

/// 認証の実体。テストでは代用品に差し替える。
final authServiceProvider = Provider<AuthService>(
  (ref) => authServiceFor(
    ref.watch(appConfigProvider).env,
    mock: const bool.fromEnvironment('MOCK_AUTH'),
  ),
);

/// [mock]（`--dart-define=MOCK_AUTH=true`）なら、手元での確認用の認証にする。
/// 認証を外す経路なので、local 以外のビルドに入っていたら動かさない。
AuthService authServiceFor(AppEnv env, {required bool mock}) {
  if (!mock) return AmplifyAuthService();
  if (env != AppEnv.local) {
    throw StateError('MOCK_AUTH は APP_ENV=local のときだけ使えます');
  }
  return MockAuthService();
}

final activityStoreProvider = Provider<ActivityStore>(
  (ref) => _PreferencesActivityStore(),
);

/// 現在時刻。テストで時刻を進めるために差し替える。
final clockProvider = Provider<DateTime Function()>((ref) => DateTime.now);

/// ログインの状態を管理する。画面遷移の制御（app_router.dart）もこの状態を見る。
final sessionControllerProvider =
    NotifierProvider<SessionController, SessionState>(SessionController.new);

class SessionController extends Notifier<SessionState> {
  AuthService get _auth => ref.read(authServiceProvider);
  ActivityStore get _activity => ref.read(activityStoreProvider);
  DateTime _now() => ref.read(clockProvider)();

  /// プロファイルの取得のやり直しを待つタイマーと、その待ちを終わらせる口
  Timer? _retryTimer;
  Completer<void>? _retryWait;

  /// 取得の世代。ログアウトなどで進め、古い取得・やり直しが後から状態を書き換えないようにする
  int _generation = 0;

  /// 進行中の取得・やり直しを無効にする。
  void _cancelEnter() {
    _generation++;
    _retryTimer?.cancel();
    if (_retryWait?.isCompleted == false) _retryWait!.complete();
    _retryTimer = _retryWait = null;
  }

  @override
  SessionState build() {
    ref.onDispose(_cancelEnter);
    // 起動時に、ブラウザに残っているログイン情報を確かめる
    Future.microtask(_restore);
    return const SessionLoading();
  }

  /// 状態の確認をやり直す（[SessionUnavailable] のときの「再試行」）。
  Future<void> retry() {
    state = const SessionLoading();
    return _restore();
  }

  Future<void> _restore() async {
    try {
      final config =
          (await ref.read(apiProvider).account.getAppConfig()).cognito;
      await _auth.initialize(
        AuthSettings(
          region: config.region,
          userPoolId: config.userPoolId,
          webClientId: config.webClientId,
        ),
      );
      if (!await _auth.isSignedIn()) {
        // サインアウトを通らずにログイン情報が消えていたときも、前の利用者の覚え書きを残さない
        await _forget();
        state = const SessionSignedOut();
      } else if (await _isIdleTooLong()) {
        await _expire();
      } else {
        await _enter();
      }
    } on Object {
      state = const SessionUnavailable();
    }
  }

  /// ログイン済みの利用者のプロファイルを確かめ、ログイン中の状態にする。
  ///
  /// プロファイルの取得が一時的な理由で失敗したら、[profileRetryDelays] の間隔で自動でやり直す。
  Future<void> _enter() async {
    _cancelEnter();
    final generation = _generation;
    for (var attempt = 0; ; attempt++) {
      try {
        // やり直しを待つ間に休止して、無操作の上限を超えていたら、時刻を書き直さずに打ち切る
        // （起動時は確認済み、サインイン直後は時刻が無いので、初回は必ず通る）
        if (await _isIdleTooLong()) {
          if (generation == _generation) await _expire();
          return;
        }
        if (generation != _generation) return;
        await _activity.write(_now());
        // 先にトークンを確かめる。期限切れなら、API を呼ぶ前にログアウトにする。
        // 一時的に更新できないだけなら AuthFailure になり、下でやり直せる状態にする
        if (await _auth.getAccessToken() == null) {
          if (generation == _generation) await _expire();
          return;
        }
        final profile = await ref.read(apiProvider).profile.getProfile();
        if (generation != _generation) return;
        state = SessionSignedIn(
          onboardingCompleted: profile.onboardingCompleted,
        );
        return;
      } on Object catch (error) {
        // 待っている間にログアウトした・画面が破棄された
        if (generation != _generation) return;
        final kind = error is AuthFailure
            ? null
            : ApiException.from(error).kind;
        if (kind == ApiErrorKind.unauthorized) {
          // ログイン情報が無効になっている（全端末ログアウト・退会など）
          await _expire();
          return;
        }
        const temporary = {
          ApiErrorKind.server,
          ApiErrorKind.timeout,
          ApiErrorKind.network,
          // メールアドレスを読む認証基盤（Cognito）に、サーバがつながらなかった（502）
          ApiErrorKind.externalService,
        };
        if (!temporary.contains(kind) || attempt >= profileRetryDelays.length) {
          state = const SessionUnavailable();
          return;
        }
        state = const SessionLoading(retrying: true);
        final wait = _retryWait = Completer<void>();
        _retryTimer = Timer(profileRetryDelays[attempt], wait.complete);
        await wait.future;
        if (generation != _generation) return;
      }
    }
  }

  Future<bool> _isIdleTooLong() async {
    final lastActiveAt = await _activity.read();
    return lastActiveAt != null &&
        _now().difference(lastActiveAt) >= sessionIdleTimeout;
  }

  /// サインインする。確認コードが未入力のアカウントなら、ログインせずにその旨を返す。
  Future<SignInOutcome> signIn({
    required String email,
    required String password,
  }) async {
    final outcome = await _auth.signIn(email: email, password: password);
    if (outcome == SignInOutcome.signedIn) {
      state = const SessionLoading();
      // サインアウトの消去より後に保存が終わった覚え書きも、次の利用者に渡さない
      await _forget();
      await _enter();
    }
    return outcome;
  }

  /// ログアウトする（利用者の操作によるもの）。
  ///
  /// この端末のログイン情報を消せなかったときは、ログイン中のまま [AuthFailure] を投げる
  /// （ログアウトできていないのに、できたように見せない）。
  Future<void> signOut() async {
    try {
      await _auth.signOut();
    } on AuthFailure catch (failure) {
      if (failure.kind == AuthFailureKind.signOutFailed) rethrow;
      // それ以外（サーバ側の取り消しの失敗など）は、端末のログイン情報が消えているので先へ進む
    }
    _cancelEnter();
    await _forget();
    state = const SessionSignedOut();
  }

  /// ログインを打ち切る（無操作の上限・期限切れ・サーバがトークンを受け付けない、など）。
  ///
  /// ログイン情報はもう使えないので、端末から消せなくても、ログイン画面へ戻す。
  Future<void> _expire() async {
    // サインアウトを待つ間に、やり直しの取得が出ないよう、先に止める
    _cancelEnter();
    try {
      await _auth.signOut();
    } on AuthFailure {
      // 消せなくても、使えないログイン情報が残るだけ。次の起動時にもう一度ここへ来る
    }
    await _forget();
    state = const SessionSignedOut();
  }

  /// この端末に残した、利用者の覚え書き（最後の操作の時刻・確認の途中の計画・買う品目）を消す。
  Future<void> _forget() async {
    await _activity.clear();
    ref.read(purchaseItemsProvider).clear();
    await PlanStore.clear();
  }

  /// 初回設定が終わったことを反映する（オンボーディングの完了時に呼ぶ）。
  void markOnboardingCompleted() {
    if (state is SessionSignedIn) {
      state = const SessionSignedIn(onboardingCompleted: true);
    }
  }

  /// API が 401 を返したときに呼ぶ。ログインが無効になっている（期限切れ・ほかの端末での
  /// ログアウト・退会など）ので、この端末もログアウトしてログイン画面へ戻す。
  Future<void> handleUnauthorized() async {
    if (state is SessionSignedIn) await _expire();
  }

  /// サーバ側でログインを無効にした（全端末ログアウト・退会）あとに呼ぶ。
  /// この端末のログイン情報も消して、ログイン画面へ戻す。
  Future<void> signedOutElsewhere() => _expire();

  /// API に付けるアクセストークン。
  ///
  /// 無操作の時間が上限を超えていたとき、またはログインの有効期限が切れていたときは、
  /// ログアウトして null を返す。一時的な理由でトークンを更新できなかったときは
  /// [AuthFailure] を投げる（ログアウトはしない）。
  Future<String?> getAccessToken() async {
    final signedIn = state is SessionSignedIn;
    if (!signedIn && state is! SessionLoading) return null;
    if (await _isIdleTooLong()) {
      await _expire();
      return null;
    }
    final token = await _auth.getAccessToken();
    if (token == null) {
      // ログイン中のはずなのにトークンが無い＝ログインの有効期限が切れた
      if (signedIn) await _expire();
      return null;
    }
    // ログアウトの処理と重なったときに、消した記録を書き戻さない
    if (state is! SessionSignedOut) await _activity.write(_now());
    return token;
  }
}
