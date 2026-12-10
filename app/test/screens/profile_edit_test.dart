import 'dart:async';

import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/auth/auth_service.dart';
import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:ai_schedule_app/widgets/suggestion_field.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../auth/fake_auth_service.dart';
import '../helpers.dart';

const _home = '東京都千代田区丸の内1丁目';
const _newHome = '日本、東京都新宿区西新宿2丁目';

Map<String, Object?> _station(String code, String name, [String? label]) => {
  'stationCode': code,
  'stationName': name,
  'label': ?label,
};

/// プロファイル編集画面を直接開く（自宅・駅1件・標準・30分の利用者）。
Future<TestEnvironment> _pump(
  WidgetTester tester, {
  double width = 390,
  void Function(TestEnvironment env)? prepare,
}) {
  final env = TestEnvironment()
    ..addUser(signedIn: true)
    ..profile['homeAddress'] = _home
    ..frequentStations = [_station('00001', '東京', '自宅')]
    ..addressSuggestions = [
      {'placeId': 'place-shinjuku', 'description': _newHome},
    ]
    ..stationSuggestions = [
      {'stationCode': '00004254', 'stationName': '新宿', 'prefecture': '東京都'},
    ];
  prepare?.call(env);
  return pumpApp(
    tester,
    env: env,
    width: width,
    initialLocation: '/settings/profile',
  );
}

/// 画面の外にあっても、スクロールしてから押す。
Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

/// 入力欄に文字を入れ、候補の取得が終わるまで待ってから、[label] の候補を選ぶ。
Future<void> _choose(
  WidgetTester tester,
  String key,
  String text,
  String label,
) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await enter(tester, key, text);
  await tester.pump(suggestionDebounce);
  await tester.pumpAndSettle();
  await tester.tap(find.widgetWithText(InkWell, label).first);
  await tester.pumpAndSettle();
}

String _text(WidgetTester tester, String key) =>
    tester.widget<TextField>(find.byKey(Key(key))).controller!.text;

List<RequestOptions> _saved(TestEnvironment env) =>
    env.requestsTo('/api/profile', method: 'PUT');

void main() {
  testWidgets('現在の値を出す（IT-148）', (tester) async {
    await _pump(
      tester,
      prepare: (env) => env.profile
        ..['walkingSpeed'] = 'fast'
        ..['preparationTimeMinutes'] = 45,
    );

    expectScreen('プロファイル編集');
    expect(find.text(testEmail), findsOneWidget);
    expect(_text(tester, 'profile-home-address'), _home);
    expect(find.text('東京'), findsOneWidget);
    expect(find.widgetWithText(TextFormField, '自宅'), findsOneWidget);
    expect(find.textContaining('1/20件'), findsOneWidget);
    expect(
      tester
          .widget<DropdownButtonFormField<WalkingSpeed>>(
            find.byKey(const Key('profile-walking-speed')),
          )
          .initialValue,
      WalkingSpeed.fast,
    );
    expect(_text(tester, 'profile-preparation-time'), '45');
  });

  testWidgets('候補から別の住所を選んで保存すると、住所と候補の ID を送り、設定へ戻る（IT-149）', (tester) async {
    final env = await _pump(tester);

    await _choose(tester, 'profile-home-address', '新宿区西新宿', _newHome);
    await _tap(tester, 'profile-save');

    expect(bodyOf(_saved(env).single), {
      'homeAddress': _newHome,
      'homePlaceId': 'place-shinjuku',
      'frequentStations': [_station('00001', '東京', '自宅')],
      'walkingSpeed': 'normal',
      'preparationTimeMinutes': 30,
    });
    expect(find.text('保存しました'), findsOneWidget);
    expectScreen('アカウント・設定');

    // 開き直すと、取り直した値が出る
    await tapButton(tester, 'プロファイル編集');
    expect(_text(tester, 'profile-home-address'), _newHome);
  });

  testWidgets('住所を変えなければ、住所は送らない（座標を取り直さない）', (tester) async {
    final env = await _pump(tester);

    await enter(tester, 'profile-preparation-time', '20');
    await _tap(tester, 'profile-save');

    final body = bodyOf(_saved(env).single);
    expect(body.containsKey('homeAddress'), isFalse);
    expect(body.containsKey('homePlaceId'), isFalse);
    expect(body['preparationTimeMinutes'], 20);
  });

  testWidgets('住所を書き換えても、元の文字に戻せば送らない。候補から同じ住所を選び直したら送る', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) => env.addressSuggestions = [
        {'placeId': 'place-home', 'description': _home},
      ],
    );

    await enter(tester, 'profile-home-address', '別の住所');
    await enter(tester, 'profile-home-address', _home);
    await _tap(tester, 'profile-save');
    expect(bodyOf(_saved(env).single).containsKey('homeAddress'), isFalse);
    expect(bodyOf(_saved(env).single).containsKey('homePlaceId'), isFalse);

    await tapButton(tester, 'プロファイル編集');
    await _choose(tester, 'profile-home-address', '東京都千代田区', _home);
    await _tap(tester, 'profile-save');
    expect(bodyOf(_saved(env).last), containsPair('homeAddress', _home));
    expect(bodyOf(_saved(env).last), containsPair('homePlaceId', 'place-home'));
  });

  testWidgets('駅を追加してラベルを付け、既存の駅を消せる（IT-150）', (tester) async {
    final env = await _pump(tester);

    await _choose(tester, 'profile-station', '新宿', '新宿');
    expect(find.textContaining('2/20件'), findsOneWidget);
    await enter(tester, 'station-label-00004254', ' 勤務先 ');
    await tester.pump();
    await tester.tap(find.byTooltip('東京を削除'));
    await tester.pumpAndSettle();
    await _tap(tester, 'profile-save');

    expect(bodyOf(_saved(env).single)['frequentStations'], [
      _station('00004254', '新宿', '勤務先'),
    ]);
  });

  testWidgets('同じ名前で駅コードの違う駅の先頭を消しても、残った駅のラベルは変わらない', (tester) async {
    final env = await _pump(
      tester,
      prepare: (env) => env.frequentStations = [
        _station('code-a', '大久保', '自宅'),
        _station('code-b', '大久保', '勤務先'),
      ],
    );

    await tester.tap(find.byTooltip('大久保を削除').first);
    await tester.pumpAndSettle();
    expect(find.widgetWithText(TextFormField, '勤務先'), findsOneWidget);
    expect(find.widgetWithText(TextFormField, '自宅'), findsNothing);

    await _tap(tester, 'profile-save');
    expect(bodyOf(_saved(env).single)['frequentStations'], [
      _station('code-b', '大久保', '勤務先'),
    ]);
  });

  testWidgets('保存中は、入力を変えられない。失敗したら、また変えられる', (tester) async {
    final env = await _pump(tester);
    bool locked() => tester
        .widget<AbsorbPointer>(find.byKey(const Key('profile-fields')))
        .absorbing;
    expect(locked(), isFalse);

    final reply = Completer<ResponseBody>();
    env.failures['/api/profile'] = (_) => reply.future;
    final save = find.byKey(const Key('profile-save'));
    await tester.ensureVisible(save);
    await tester.tap(save);
    await tester.tap(save);
    await tester.pump(const Duration(seconds: 1));
    expect(_saved(env), hasLength(1));
    expect(locked(), isTrue);
    // 押しても、駅は消えない
    await tester.tap(find.byTooltip('東京を削除'), warnIfMissed: false);
    await tester.pump();
    expect(find.textContaining('1/20件'), findsOneWidget);

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(locked(), isFalse);
    await tester.tap(find.byTooltip('東京を削除'));
    await tester.pumpAndSettle();
    expect(find.textContaining('0/20件'), findsOneWidget);
  });

  testWidgets('駅は20件まで。21件目は追加できない旨を出す（IT-151）', (tester) async {
    await _pump(
      tester,
      prepare: (env) => env.frequentStations = [
        for (var i = 0; i < 20; i++) _station('code-$i', '駅$i'),
      ],
    );

    expect(find.textContaining('20/20件'), findsOneWidget);
    await _choose(tester, 'profile-station', '新宿', '新宿');
    expect(find.textContaining('20件まで登録できます'), findsOneWidget);
    expect(find.textContaining('20/20件'), findsOneWidget);
  });

  testWidgets('住所が空・準備時間が数字でなければ、入力欄の下に出して送らない（IT-152）', (tester) async {
    final env = await _pump(tester);

    await enter(tester, 'profile-home-address', '  ');
    await enter(tester, 'profile-preparation-time', 'abc');
    await _tap(tester, 'profile-save');

    expect(find.text('自宅住所を入力してください'), findsOneWidget);
    expect(find.text('準備時間は半角数字で入力してください'), findsOneWidget);
    expect(_saved(env), isEmpty);
    expectScreen('プロファイル編集');
  });

  testWidgets('徒歩速度を変えて保存できる（IT-154）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'profile-walking-speed');
    await tester.tap(find.text('速い').last);
    await tester.pumpAndSettle();
    await _tap(tester, 'profile-save');

    expect(bodyOf(_saved(env).single)['walkingSpeed'], 'fast');
  });

  testWidgets('保存せずに戻ると、何も送らない（IT-155）', (tester) async {
    final env = await _pump(tester);

    await enter(tester, 'profile-preparation-time', '60');
    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();

    expectScreen('アカウント・設定');
    expect(_saved(env), isEmpty);
    await tapButton(tester, 'プロファイル編集');
    expect(_text(tester, 'profile-preparation-time'), '30');
  });

  testWidgets('メールアドレスを、確認コードで変更できる（IT-153）', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'profile-email-change');

    // 形式の誤り・現在と同じアドレスは送らない
    await tapKey(tester, 'email-change-next');
    expect(find.text('メールアドレスを入力してください'), findsOneWidget);
    await enter(tester, 'email-change-email', testEmail);
    await tapKey(tester, 'email-change-next');
    expect(find.text('現在と同じメールアドレスです'), findsOneWidget);

    await enter(tester, 'email-change-email', 'new@example.com');
    await tapKey(tester, 'email-change-next');
    expect(find.textContaining('new@example.com に届いた確認コード'), findsOneWidget);

    // コードの誤りは、入力欄の下に出す
    await enter(tester, 'email-change-code', '000000');
    await tapKey(tester, 'email-change-next');
    expect(find.text('確認コードが正しくありません'), findsOneWidget);

    await enter(tester, 'email-change-code', FakeAuthService.validCode);
    await tapKey(tester, 'email-change-next');
    expect(env.auth.calls, [
      'requestEmailChange:new@example.com',
      'confirmEmailChange:000000',
      'confirmEmailChange:${FakeAuthService.validCode}',
    ]);
    expect(find.text('メールアドレスを変更しました'), findsOneWidget);
    // サーバが古い値を返す間も、新しいアドレスを出す
    expect(find.text('new@example.com'), findsOneWidget);
    expect(find.text(testEmail), findsNothing);
    // ほかの入力は残り、プロファイルは保存しない
    expect(_saved(env), isEmpty);
  });

  testWidgets('メールアドレスの変更：確認コードを再送できる。再送のあと30秒は押せない', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'profile-email-change');
    // アドレスを送る前は、再送を出さない
    expect(find.byKey(const Key('email-resend')), findsNothing);
    await enter(tester, 'email-change-email', 'new@example.com');
    await tapKey(tester, 'email-change-next');

    bool canResend() => tester
        .widget<TextButton>(find.byKey(const Key('email-resend')))
        .enabled;

    // 失敗は入力欄の下に出し、すぐやり直せる
    env.auth.failOn['resendEmailChangeCode'] = AuthFailureKind.tooManyAttempts;
    await tapKey(tester, 'email-resend');
    expect(find.textContaining('試行回数が多すぎます'), findsOneWidget);
    expect(find.text('確認コードを再送しました'), findsNothing);
    expect(canResend(), isTrue);

    await tapKey(tester, 'email-resend');
    expect(find.text('確認コードを再送しました'), findsOneWidget);
    expect(find.textContaining('試行回数が多すぎます'), findsNothing);
    expect(canResend(), isFalse);
    await tester.pump(const Duration(seconds: 29));
    expect(canResend(), isFalse);
    await tester.pump(const Duration(seconds: 1));
    expect(canResend(), isTrue);
    expect(env.auth.calls.where((c) => c == 'resendEmailChangeCode').length, 2);

    // 再送のあとも、届いたコードで変更できる
    await enter(tester, 'email-change-code', FakeAuthService.validCode);
    await tapKey(tester, 'email-change-next');
    expect(find.text('メールアドレスを変更しました'), findsOneWidget);
  });

  testWidgets('メールアドレスの変更：使用済みのアドレスは理由を出す。キャンセルすると何も変わらない', (tester) async {
    final env = await _pump(tester);
    env.auth.addUser('taken@example.com', testPassword);
    await _tap(tester, 'profile-email-change');

    await enter(tester, 'email-change-email', 'taken@example.com');
    await tapKey(tester, 'email-change-next');
    expect(find.text('このメールアドレスは登録済みです'), findsOneWidget);

    await tester.tap(find.text('キャンセル'));
    await tester.pumpAndSettle();
    expect(find.text(testEmail), findsOneWidget);
    expect(find.text('メールアドレスを変更しました'), findsNothing);
  });

  testWidgets('保存の 400 は、サーバの文を入力欄の下に出す', (tester) async {
    final env = await _pump(tester);
    env.profileSaveFailure = (
      400,
      {
        'error': {
          'code': 'VALIDATION_ERROR',
          'message': '入力内容を確認してください',
          'requestId': 'req-1',
          'details': [
            {'field': 'homeAddress', 'message': '住所を確認できませんでした。入力内容を確認してください'},
            {'field': 'frequentStations.0.label', 'message': '50文字以内で入力してください'},
          ],
        },
      },
    );

    await enter(tester, 'profile-home-address', 'どこか');
    await _tap(tester, 'profile-save');

    expect(find.text('住所を確認できませんでした。入力内容を確認してください'), findsOneWidget);
    expect(find.text('50文字以内で入力してください'), findsOneWidget);
    expectScreen('プロファイル編集');
    expect(_text(tester, 'profile-home-address'), 'どこか');
  });

  testWidgets('保存で通信できなければ、フォームの下にエラーと再試行を出す。入力は残る', (tester) async {
    final env = await _pump(tester);
    await enter(tester, 'profile-preparation-time', '15');
    env.profileFailureStatus = 500;
    await _tap(tester, 'profile-save');

    expect(find.text('テスト用の失敗'), findsOneWidget);
    expect(_text(tester, 'profile-preparation-time'), '15');

    env.profileFailureStatus = null;
    await tester.ensureVisible(find.text(LoadErrorView.retryLabel));
    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(find.text('保存しました'), findsOneWidget);
    expect(bodyOf(_saved(env).last)['preparationTimeMinutes'], 15);
    expectScreen('アカウント・設定');
  });

  testWidgets('取得に失敗したら、エラーと再試行を出す', (tester) async {
    final env = await _pump(tester);
    // 設定画面へ戻ってから、プロファイルの取得だけを失敗させて開き直す
    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();
    env.profileFailureStatus = 500;
    await tapButton(tester, 'プロファイル編集');
    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    expect(find.byKey(const Key('profile-save')), findsNothing);

    env.profileFailureStatus = null;
    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(_text(tester, 'profile-home-address'), _home);
  });

  testWidgets('Web 幅（1280）でも、はみ出さない', (tester) async {
    await _pump(
      tester,
      width: 1280,
      prepare: (env) =>
          env.frequentStations = [_station('1', 'とても長い駅名' * 10, 'ラベル' * 16)],
    );
    expect(tester.takeException(), isNull);
    expectScreen('プロファイル編集');
  });
}
