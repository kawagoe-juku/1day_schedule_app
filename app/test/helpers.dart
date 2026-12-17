import 'dart:async';
import 'dart:convert';

import 'package:ai_schedule_app/api/api_client.dart';
import 'package:ai_schedule_app/app.dart';
import 'package:ai_schedule_app/auth/session_controller.dart';
import 'package:ai_schedule_app/config/app_config.dart';
import 'package:ai_schedule_app/routing/app_router.dart';
import 'package:ai_schedule_app/widgets/app_frame.dart';
import 'package:ai_schedule_app/widgets/open_url.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api/fake_http_adapter.dart';
import 'auth/fake_auth_service.dart';

const testEmail = 'user@example.com';
const testPassword = 'Password1';

/// テスト中のアプリの外側（認証・サーバ・時刻）の代用品。
class TestEnvironment {
  final auth = FakeAuthService();
  final activity = MemoryActivityStore();

  /// 起動の時点でブラウザに残っている値（shared_preferences。キーは `flutter.` を付けない）
  final stored = <String, Object>{};

  /// 現在時刻（テストの中で進められる）
  DateTime now = DateTime(2026, 11, 11, 12);

  /// サーバが返すプロファイルの「初回設定が済んでいるか」
  bool onboardingCompleted = true;

  /// `GET /api/config` が返す、ブラウザ用の地図のキー（無ければ項目なし）
  String? googleMapsBrowserKey;

  /// true の間、`GET /api/config` を失敗させる
  bool configUnavailable = false;

  /// `/api/profile`（取得・保存とも）を、このステータスの失敗にする（401：トークンの失効、500：サーバの障害）
  int? profileFailureStatus;

  /// サーバにあるプロファイルの、よく使う駅
  List<Map<String, Object?>> frequentStations = [];

  /// `GET /api/geo/address-suggestions` が返す候補
  List<Map<String, Object?>> addressSuggestions = [];

  /// `GET /api/geo/station-suggestions` が返す候補
  List<Map<String, Object?>> stationSuggestions = [];

  /// true の間、候補の API（住所・駅名）を 502 にする
  bool suggestionsUnavailable = false;

  /// `PUT /api/profile` を、この応答（ステータスと本文）の失敗にする
  (int, Map<String, Object?>)? profileSaveFailure;

  /// `PUT /api/profile` で最後に保存された内容（保存されていなければ null）
  Map<String, Object?>? savedProfile;

  /// サーバにあるプロファイルの値（保存した項目が、ここに重なる）
  final Map<String, Object?> profile = {};

  /// サーバにある設定（`/api/privacy-settings`・`/api/point-programs`・`/api/notification-settings` が読み書きする）
  Map<String, Object?> privacySettings = {
    'memoUsageConsent': false,
    'locationUsageConsent': false,
    'calendarUsageConsent': false,
  };
  List<Object?> enabledPrograms = [];
  bool notificationEnabled = false;

  /// サーバにあるカレンダー連携（`google`・`outlook` → `status`・`connectedAt`・`lastSyncedAt`）。無ければ未連携
  final Map<String, Map<String, Object?>> integrations = {};

  /// 連携の開始で、アプリが開こうとした外部の URL（開いた順）
  final openedUrls = <String>[];

  /// 設定・アカウントの API のうち、このパスへの次の1回の応答を差し替える（失敗・遅い応答をまねる）
  final failures = <String, FutureOr<ResponseBody> Function(RequestOptions)>{};

  /// 計画の API（`/agent/plans` 以下）の応答。テストごとに差し替える
  FutureOr<ResponseBody> Function(RequestOptions options)? planHandler;

  /// サーバにあるルーティン・メモ（`/api/routines`・`/api/memos` が、この一覧を読み書きする）
  final List<Map<String, Object?>> routines = [];
  final List<Map<String, Object?>> memos = [];

  /// ルーティン・メモの API の、次の1回の応答を差し替える（失敗・遅い応答をまねる）
  FutureOr<ResponseBody> Function(RequestOptions options)? recordFailure;
  int _nextRecordId = 1;

  late final FakeHttpAdapter server = FakeHttpAdapter(_respond);

  /// 計画の API への呼び出し（呼ばれた順）。
  List<RequestOptions> get planRequests => [
    for (final request in server.requests)
      if (request.uri.path.startsWith('/agent/plans')) request,
  ];

  /// [path] への呼び出し（呼ばれた順）。
  List<RequestOptions> requestsTo(String path, {String method = 'GET'}) => [
    for (final request in server.requests)
      if (request.uri.path == path && request.method == method) request,
  ];

  Map<String, Object?> _profile() => {
    'email': testEmail,
    'onboardingCompleted': onboardingCompleted,
    'homeAddress': profile['homeAddress'],
    'homeLocation': profile['homeAddress'] == null
        ? null
        : {'lat': 35.681236, 'lng': 139.767125},
    'frequentStations': profile['frequentStations'] ?? frequentStations,
    'walkingSpeed': profile['walkingSpeed'] ?? 'normal',
    'preparationTimeMinutes': profile['preparationTimeMinutes'] ?? 30,
    'priorityCondition': profile['priorityCondition'] ?? 'on_time',
    'termsAcceptedAt': profile['acceptTerms'] == true
        ? '2026-11-11T12:00:00+09:00'
        : null,
  };

  static const _programs = {
    'rakuten': ('楽天ポイント', ['ファミリーマート', 'マクドナルド', 'すき家', 'ガスト']),
    'vpoint': ('Vポイント', ['ファミリーマート', 'ウエルシア']),
    'dpoint': ('dポイント', ['ローソン', 'マツモトキヨシ', 'ライフ', '東急ストア']),
    'ponta': ('Ponta', ['ローソン', '成城石井', 'すき家', '大戸屋']),
    'waon': ('WAON POINT', ['イオン', 'ミニストップ', 'ウエルシア']),
    'nanaco': ('nanaco', ['セブン-イレブン', 'イトーヨーカドー', 'デニーズ']),
  };

  /// メモリ上の設定・アカウントの API。
  FutureOr<ResponseBody>? _settings(RequestOptions options) {
    final path = options.uri.path;
    if (failures.remove(path) case final failure?) return failure(options);
    final body = options.data is String
        ? bodyOf(options)
        : const <String, Object?>{};
    final put = options.method == 'PUT';
    switch (path) {
      case '/api/privacy-settings':
        if (put) privacySettings = body;
        return FakeHttpAdapter.jsonResponse(200, privacySettings);
      case '/api/point-programs':
        if (put) enabledPrograms = body['enabledProgramCodes']! as List;
        return FakeHttpAdapter.jsonResponse(200, {
          'items': [
            for (final MapEntry(key: code, value: (name, chains))
                in _programs.entries)
              {
                'programCode': code,
                'programName': name,
                'storeChains': chains,
                'isEnabled': enabledPrograms.contains(code),
              },
          ],
        });
      case '/api/notification-settings':
        if (put) notificationEnabled = body['notificationEnabled']! as bool;
        return FakeHttpAdapter.jsonResponse(200, {
          'notificationEnabled': notificationEnabled,
          'deliveryAvailable': false,
        });
      case '/api/account/logout-all' || '/api/account':
        return ResponseBody.fromString('', 204);
      case '/api/integrations':
        return FakeHttpAdapter.jsonResponse(200, {
          'items': [
            for (final provider in const ['google', 'outlook'])
              {
                'provider': provider,
                'status': 'not_connected',
                'connectedAt': null,
                'lastSyncedAt': null,
                ...?integrations[provider],
              },
          ],
        });
    }
    if (options.uri.pathSegments case ['api', 'integrations', final provider]) {
      if (options.method == 'DELETE') {
        integrations.remove(provider);
        return ResponseBody.fromString('', 204);
      }
      return FakeHttpAdapter.jsonResponse(200, {
        'authorizationUrl': 'https://provider.example.com/auth?p=$provider',
      });
    }
    return null;
  }

  ResponseBody _suggestions(List<Map<String, Object?>> items) =>
      suggestionsUnavailable
      ? FakeHttpAdapter.jsonResponse(502, {
          'error': {
            'code': 'EXTERNAL_SERVICE_ERROR',
            'message': '外部サービスの呼び出しに失敗しました',
            'requestId': 'req-3',
          },
        })
      : FakeHttpAdapter.jsonResponse(200, {'items': items});

  /// メモリ上のルーティン・メモの API（一覧・登録・更新・削除・スキップ）。
  FutureOr<ResponseBody> _records(
    RequestOptions options,
    List<Map<String, Object?>> rows,
    List<String> segments,
  ) {
    if (recordFailure case final failure?) {
      recordFailure = null;
      return failure(options);
    }
    const stamp = '2026-11-11T12:00:00+09:00';
    final body = options.data is String
        ? bodyOf(options)
        : const <String, Object?>{};
    if (segments.isEmpty) {
      if (options.method == 'GET') {
        return FakeHttpAdapter.jsonResponse(200, {'items': rows});
      }
      final created = {
        'id': _nextRecordId++,
        if (rows == memos) 'checkedLines': <int>[] else 'skippedToday': false,
        ...body,
        'createdAt': stamp,
        'updatedAt': stamp,
        if (rows == memos) 'expiresAt': '2026-11-18T12:00:00+09:00',
      };
      // メモは新しい順、ルーティンは登録順
      rows == memos ? rows.insert(0, created) : rows.add(created);
      return FakeHttpAdapter.jsonResponse(201, created);
    }
    final index = rows.indexWhere((row) => '${row['id']}' == segments.first);
    if (index < 0) {
      return errorResponse(404, 'NOT_FOUND', '対象が見つかりません');
    }
    if (options.method == 'DELETE') {
      rows.removeAt(index);
      return ResponseBody.fromString('', 204);
    }
    final row = rows[index];
    rows[index] = segments.length == 2
        ? {...row, 'skippedToday': body['skipped']}
        : rows == memos
        ? {...row, ...body}
        // ルーティンの更新は、全体の置き換え（省いた場所・時刻は消える）
        : {
            for (final key in const ['id', 'skippedToday', 'createdAt'])
              key: row[key],
            ...body,
            'updatedAt': stamp,
          };
    return FakeHttpAdapter.jsonResponse(200, rows[index]);
  }

  FutureOr<ResponseBody> _respond(RequestOptions options) {
    if (planHandler case final handler?
        when options.uri.path.startsWith('/agent/plans')) {
      return handler(options);
    }
    if (options.uri.pathSegments case [
      'api',
      final kind && ('routines' || 'memos'),
      ...final rest,
    ]) {
      return _records(options, kind == 'memos' ? memos : routines, rest);
    }
    if (_settings(options) case final response?) return response;
    switch (options.uri.path) {
      case '/api/config':
        if (configUnavailable) {
          throw DioException.connectionError(
            requestOptions: options,
            reason: 'テスト用の通信エラー',
          );
        }
        return FakeHttpAdapter.jsonResponse(200, {
          'cognito': {
            'region': 'ap-northeast-1',
            'userPoolId': 'ap-northeast-1_TestPool1',
            'webClientId': 'test-web-client',
          },
          'googleMapsBrowserKey': ?googleMapsBrowserKey,
        });
      case '/api/profile':
        if (options.headers['Authorization'] == null) {
          return FakeHttpAdapter.jsonResponse(401, {
            'error': {
              'code': 'UNAUTHORIZED',
              'message': '認証が必要です',
              'requestId': 'req-1',
            },
          });
        }
        if (profileFailureStatus case final status?) {
          return FakeHttpAdapter.jsonResponse(status, {
            'error': {
              'code': status == 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR',
              'message': 'テスト用の失敗',
              'requestId': 'req-2',
            },
          });
        }
        if (options.method == 'PUT') {
          if (profileSaveFailure case (final status, final body)?) {
            return FakeHttpAdapter.jsonResponse(status, body);
          }
          final body = (jsonDecode(options.data as String) as Map)
              .cast<String, Object?>();
          savedProfile = body;
          profile.addAll(body);
          if (body['completeOnboarding'] == true) onboardingCompleted = true;
        }
        return FakeHttpAdapter.jsonResponse(200, _profile());
      case '/api/geo/address-suggestions':
        return _suggestions(addressSuggestions);
      case '/api/geo/station-suggestions':
        return _suggestions(stationSuggestions);
    }
    return FakeHttpAdapter.jsonResponse(404, null);
  }

  /// 登録済み（確認済み）の利用者を1人用意する。
  void addUser({bool signedIn = false}) {
    auth.addUser(testEmail, testPassword);
    if (signedIn) auth.signedInEmail = testEmail;
  }
}

/// 画面幅を決めてアプリを起動する。[width] の既定はスマートフォン幅。
///
/// [env] を渡さなければ、初回設定まで済んだ利用者がログイン済みの状態で起動する。
Future<TestEnvironment> pumpApp(
  WidgetTester tester, {
  double width = 390,
  TestEnvironment? env,

  /// 起動時に開く場所（ブラウザでその URL を開いた・再読み込みした、という状況）
  String initialLocation = '/',

  /// false なら、起動の処理が落ち着くのを待たずに返す（途中の表示を確かめるとき）
  bool settle = true,
}) async {
  final environment = env ?? (TestEnvironment()..addUser(signedIn: true));
  // ブラウザに残す値（確認の途中の計画・買う品目）。テストごとに [TestEnvironment.stored] から始める
  SharedPreferences.setMockInitialValues(environment.stored);
  tester.view.physicalSize = Size(width, 844);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      retry: (retryCount, error) => null,
      overrides: [
        authServiceProvider.overrideWithValue(environment.auth),
        activityStoreProvider.overrideWithValue(environment.activity),
        clockProvider.overrideWithValue(() => environment.now),
        initialLocationProvider.overrideWithValue(initialLocation),
        openUrlProvider.overrideWithValue(environment.openedUrls.add),
        apiDioProvider.overrideWith(
          (ref) => createApiDio(
            config: const AppConfig(env: AppEnv.local, apiBaseUrl: ''),
            getAccessToken: ref.watch(accessTokenGetterProvider),
            onUnauthorized: () => ref
                .read(sessionControllerProvider.notifier)
                .handleUnauthorized(),
            httpClientAdapter: environment.server,
          ),
        ),
      ],
      child: const App(),
    ),
  );
  if (settle) await tester.pumpAndSettle();
  return environment;
}

/// 見出しに [title] が出ていること（＝その画面が開いていること）を確かめる。
void expectScreen(String title) {
  expect(
    find.descendant(
      of: find.bySemanticsLabel(title),
      matching: find.text(title),
    ),
    findsOneWidget,
    reason: '「$title」画面が開いていない',
  );
}

/// [label] のボタンを押して、画面が切り替わるのを待つ。
Future<void> tapButton(WidgetTester tester, String label) async {
  final button = find.widgetWithText(OutlinedButton, label);
  // 画面の外にあっても、スクロールしてから押す
  await tester.ensureVisible(button);
  await tester.tap(button);
  await tester.pumpAndSettle();
}

/// キーで指定した入力欄に文字を入れる。
Future<void> enter(WidgetTester tester, String key, String text) =>
    tester.enterText(find.byKey(Key(key)), text);

/// キーで指定したボタンを押して、処理が終わるのを待つ。
Future<void> tapKey(WidgetTester tester, String key) async {
  await tester.tap(find.byKey(Key(key)));
  await tester.pumpAndSettle();
}

/// 起動中のアプリの中身（状態・API クライアントなど）を取り出す。
ProviderContainer containerOf(WidgetTester tester) =>
    ProviderScope.containerOf(tester.element(find.byType(AppFrame)));

/// いま開いている場所（ブラウザのアドレス欄にあたる）。
String currentLocation(WidgetTester tester) =>
    containerOf(tester)
        .read(routerProvider)
        .routerDelegate
        .currentConfiguration
        .uri
        .toString();

/// リクエストの本文（JSON）。
Map<String, Object?> bodyOf(RequestOptions request) =>
    (jsonDecode(request.data as String) as Map).cast<String, Object?>();

/// サーバの共通形式のエラー応答。[details] は `field → message`。
ResponseBody errorResponse(
  int status,
  String code,
  String message, [
  Map<String, String> details = const {},
]) => FakeHttpAdapter.jsonResponse(status, {
  'error': {
    'code': code,
    'message': message,
    'requestId': 'req-plan',
    if (details.isNotEmpty)
      'details': [
        for (final MapEntry(:key, :value) in details.entries)
          {'field': key, 'message': value},
      ],
  },
});
