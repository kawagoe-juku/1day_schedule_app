import 'dart:async';

import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../api/fake_http_adapter.dart';
import '../helpers.dart';

const _path = '/api/routines';

Map<String, Object?> _routine(
  int id,
  String name, {
  String? place,
  String? start,
  String? end,
  bool skipped = false,
}) => {
  'id': id,
  'routineName': name,
  'locationName': place,
  'startTime': start,
  'endTime': end,
  'skippedToday': skipped,
  'createdAt': '2026-11-10T09:00:00+09:00',
  'updatedAt': '2026-11-10T09:00:00+09:00',
};

/// ルーティン設定画面を直接開く。
Future<TestEnvironment> _pump(
  WidgetTester tester, {
  List<Map<String, Object?>> routines = const [],
  double width = 390,
  void Function(TestEnvironment env)? prepare,
}) {
  final env = TestEnvironment()..addUser(signedIn: true);
  env.routines.addAll(routines);
  prepare?.call(env);
  return pumpApp(tester, env: env, width: width, initialLocation: '/routines');
}

/// 画面の外にあっても、スクロールしてから押す。
Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

Future<void> _fill(
  WidgetTester tester, {
  String? name,
  String? place,
  String? start,
  String? end,
}) async {
  if (name != null) await enter(tester, 'routine-name', name);
  if (place != null) await enter(tester, 'routine-place', place);
  if (start != null) await enter(tester, 'routine-start', start);
  if (end != null) await enter(tester, 'routine-end', end);
}

ResponseBody _connectionError(RequestOptions options) =>
    throw DioException.connectionError(
      requestOptions: options,
      reason: 'テスト用の通信エラー',
    );

void main() {
  testWidgets('0件なら、その旨を出す（IT-109）', (tester) async {
    await _pump(tester);

    expectScreen('ルーティン設定');
    expect(find.text('ルーティンはまだありません'), findsOneWidget);
    expect(find.byKey(const Key('routine-new')), findsOneWidget);
  });

  testWidgets('全件を、名称・時刻・場所つきで出す（IT-110）', (tester) async {
    await _pump(
      tester,
      routines: [
        _routine(1, '通院', place: '渋谷駅', start: '10:00', end: '11:00'),
        _routine(2, '散歩'),
        _routine(3, '習い事', start: '18:00', end: '19:00', skipped: true),
        for (var i = 4; i <= 30; i++) _routine(i, 'ルーティン$i'),
      ],
    );

    for (var id = 1; id <= 30; id++) {
      expect(
        find.byKey(Key('routine-$id'), skipOffstage: false),
        findsOneWidget,
      );
    }
    expect(find.text('通院'), findsOneWidget);
    expect(find.text('10:00–11:00　@渋谷駅'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const Key('routine-2')),
        matching: find.text('時刻なし（計画には入りません）'),
      ),
      findsOneWidget,
    );
    expect(find.text('今日はスキップ'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const Key('routine-skip-3')),
        matching: find.text('スキップを取り消す'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('登録すると、一覧に戻って保存を知らせる（IT-111）', (tester) async {
    final env = await _pump(tester);

    await _tap(tester, 'routine-new');
    await _fill(
      tester,
      name: ' 通院 ',
      place: '渋谷駅',
      start: '10:00',
      end: '11:00',
    );
    await _tap(tester, 'routine-save');

    final request = env.requestsTo(_path, method: 'POST').single;
    expect(bodyOf(request), {
      'routineName': '通院',
      'locationName': '渋谷駅',
      'startTime': '10:00',
      'endTime': '11:00',
    });
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('通院'), findsOneWidget);
    expect(find.text('10:00–11:00　@渋谷駅'), findsOneWidget);
    expect(find.byKey(const Key('routine-save')), findsNothing);
    // 一覧は取り直さない（応答で差し替える）
    expect(env.requestsTo(_path), hasLength(1));
  });

  testWidgets('入力の誤りは、入力欄の下に出して送らない（IT-112〜115）', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'routine-new');

    await _tap(tester, 'routine-save');
    expect(find.text('ルーティン名を入力してください'), findsOneWidget);

    for (final time in ['25:00', '9時', '9:00']) {
      await _fill(tester, name: '通院', start: time, end: '23:00');
      await _tap(tester, 'routine-save');
      expect(find.text('HH:mm（24時間制）で入力してください'), findsOneWidget);
      expect(find.text('ルーティン名を入力してください'), findsNothing);
    }

    const pair = '開始時刻と終了時刻は、両方入力するか、両方空にしてください';
    await _fill(tester, start: '10:00', end: '');
    await _tap(tester, 'routine-save');
    expect(find.text(pair), findsOneWidget);
    await _fill(tester, start: '', end: '10:00');
    await _tap(tester, 'routine-save');
    expect(find.text(pair), findsOneWidget);

    for (final end in ['09:00', '10:00']) {
      await _fill(tester, start: '10:00', end: end);
      await _tap(tester, 'routine-save');
      expect(find.text('終了時刻は開始時刻より後にしてください'), findsOneWidget);
    }
    expect(env.requestsTo(_path, method: 'POST'), isEmpty);

    // 名称は 255 文字まで
    await enter(tester, 'routine-name', 'あ' * 256);
    final name = tester.widget<TextField>(
      find.byKey(const Key('routine-name')),
    );
    expect(name.controller!.text.length, 255);

    // キャンセルで一覧に戻る
    await tester.tap(find.widgetWithText(OutlinedButton, 'キャンセル'));
    await tester.pumpAndSettle();
    expect(find.text('ルーティンはまだありません'), findsOneWidget);
  });

  testWidgets('編集すると、全体を置き換えて保存する。場所・時刻を消せる（IT-116）', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(1, '通院', place: '渋谷駅', start: '10:00', end: '11:00')],
    );

    await _tap(tester, 'routine-edit-1');
    final name = tester.widget<TextField>(
      find.byKey(const Key('routine-name')),
    );
    expect(name.controller!.text, '通院');
    await _fill(tester, start: '13:30', end: '14:30');
    await _tap(tester, 'routine-save');
    expect(bodyOf(env.requestsTo('$_path/1', method: 'PUT').single), {
      'routineName': '通院',
      'locationName': '渋谷駅',
      'startTime': '13:30',
      'endTime': '14:30',
    });
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('13:30–14:30　@渋谷駅'), findsOneWidget);

    await _tap(tester, 'routine-edit-1');
    await _fill(tester, place: '', start: '', end: '');
    await _tap(tester, 'routine-save');
    expect(bodyOf(env.requestsTo('$_path/1', method: 'PUT').last), {
      'routineName': '通院',
    });
    expect(find.text('時刻なし（計画には入りません）'), findsOneWidget);
  });

  testWidgets('削除は確認してから。「いいえ」なら何もしない（IT-117・118）', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(1, '通院'), _routine(2, '散歩')],
    );

    await _tap(tester, 'routine-delete-1');
    expect(find.text('本当に削除しますか？'), findsOneWidget);
    await tester.tap(find.text('いいえ'));
    await tester.pumpAndSettle();
    expect(env.requestsTo('$_path/1', method: 'DELETE'), isEmpty);
    expect(find.text('通院'), findsOneWidget);

    await _tap(tester, 'routine-delete-1');
    await tester.tap(find.text('はい'));
    await tester.pumpAndSettle();
    expect(env.requestsTo('$_path/1', method: 'DELETE'), hasLength(1));
    expect(find.text('削除しました'), findsOneWidget);
    expect(find.text('通院'), findsNothing);
    expect(find.text('散歩'), findsOneWidget);
  });

  testWidgets('今日の分をスキップし、取り消せる（IT-119）', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(1, '通院', start: '10:00', end: '11:00')],
    );

    await _tap(tester, 'routine-skip-1');
    expect(bodyOf(env.requestsTo('$_path/1/skip', method: 'PUT').single), {
      'skipped': true,
    });
    expect(find.text('今日の分をスキップしました'), findsOneWidget);
    expect(find.text('今日はスキップ'), findsOneWidget);

    await _tap(tester, 'routine-skip-1');
    expect(bodyOf(env.requestsTo('$_path/1/skip', method: 'PUT').last), {
      'skipped': false,
    });
    expect(find.text('スキップを取り消しました'), findsOneWidget);
    expect(find.text('今日はスキップ'), findsNothing);
  });

  testWidgets('スキップの保存中は、そのルーティンを編集できず、続けて押しても1回だけ送る', (tester) async {
    final env = await _pump(tester, routines: [_routine(1, '通院')]);

    final reply = Completer<ResponseBody>();
    env.recordFailure = (_) => reply.future;
    final skip = find.byKey(const Key('routine-skip-1'));
    await tester.tap(skip);
    await tester.tap(skip);
    await tester.pump(const Duration(seconds: 1));
    expect(env.requestsTo('$_path/1/skip', method: 'PUT'), hasLength(1));
    expect(tester.widget<OutlinedButton>(skip).onPressed, isNull);
    OutlinedButton edit() =>
        tester.widget<OutlinedButton>(find.byKey(const Key('routine-edit-1')));
    expect(edit().onPressed, isNull);

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(tester.widget<OutlinedButton>(skip).onPressed, isNotNull);
    expect(edit().onPressed, isNotNull);
  });

  testWidgets('取得に失敗したら、エラーと再試行を出す（IT-121）', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(1, '通院')],
      prepare: (env) => env.recordFailure = _connectionError,
    );

    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    expect(find.text('通院'), findsNothing);

    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(find.text('通院'), findsOneWidget);
    expect(env.requestsTo(_path), hasLength(2));
  });

  testWidgets('取得に失敗していても新規登録でき、保存のあとに一覧を取り直す', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(5, '通院')],
      prepare: (env) => env.recordFailure = _connectionError,
    );
    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);

    await _tap(tester, 'routine-new');
    await _fill(tester, name: '習い事', start: '10:00', end: '11:00');
    await _tap(tester, 'routine-save');
    expect(find.text('保存しました'), findsOneWidget);
    // 登録した1件だけにせず、取り直した一覧を出す
    expect(find.text('通院'), findsOneWidget);
    expect(find.text('習い事'), findsOneWidget);
    expect(env.requestsTo(_path), hasLength(2));
  });

  testWidgets('保存のあとの取り直しも失敗したら、登録した1件だけにせず、エラーと再試行を出す', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(5, '通院')],
      prepare: (env) => env.recordFailure = _connectionError,
    );
    await _tap(tester, 'routine-new');
    await _fill(tester, name: '習い事', start: '10:00', end: '11:00');
    // 保存は成功し、そのあとの一覧の取得が失敗する
    env.recordFailure = (_) {
      env.recordFailure = _connectionError;
      return FakeHttpAdapter.jsonResponse(201, _routine(9, '習い事'));
    };
    await _tap(tester, 'routine-save');
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('習い事'), findsNothing);
    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    expect(find.text(LoadErrorView.retryLabel), findsOneWidget);
  });

  testWidgets('保存の 400 は、サーバの文を入力欄の下に出す', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'routine-new');
    await _fill(tester, name: '通院', start: '10:00', end: '11:00');

    env.recordFailure = (_) => errorResponse(
      400,
      'VALIDATION_ERROR',
      '入力内容を確認してください',
      {'routineName': '使用できない文字が含まれています', 'endTime': 'サーバ側の時刻エラー'},
    );
    await _tap(tester, 'routine-save');
    expect(find.text('使用できない文字が含まれています'), findsOneWidget);
    expect(find.text('サーバ側の時刻エラー'), findsOneWidget);
    expect(find.byKey(const Key('routine-save')), findsOneWidget);

    // どの項目にも当たらないエラーは、フォームの下に出す
    env.recordFailure = (_) =>
        errorResponse(400, 'VALIDATION_ERROR', '入力内容を確認してください');
    await _tap(tester, 'routine-save');
    expect(find.text('入力内容を確認してください'), findsOneWidget);
    expect(find.text('使用できない文字が含まれています'), findsNothing);
  });

  testWidgets('保存で通信できなければ、フォームの下にエラーと再試行を出す。入力は残る', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'routine-new');
    await _fill(tester, name: '通院');

    env.recordFailure = _connectionError;
    await _tap(tester, 'routine-save');
    expect(find.textContaining('通信できませんでした'), findsOneWidget);
    final name = tester.widget<TextField>(
      find.byKey(const Key('routine-name')),
    );
    expect(name.controller!.text, '通院');

    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(env.requestsTo(_path, method: 'POST'), hasLength(2));
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('通院'), findsOneWidget);
  });

  testWidgets('保存中は、ボタンを押しても二重に送らない', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'routine-new');
    await _fill(tester, name: '通院');

    final reply = Completer<ResponseBody>();
    env.recordFailure = (_) => reply.future;
    await tester.tap(find.byKey(const Key('routine-save')));
    await tester.pump();
    final save = tester.widget<FilledButton>(
      find.byKey(const Key('routine-save')),
    );
    expect(save.onPressed, isNull);
    await tester.tap(
      find.byKey(const Key('routine-save')),
      warnIfMissed: false,
    );
    await tester.pump(const Duration(seconds: 1));
    expect(env.requestsTo(_path, method: 'POST'), hasLength(1));

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(find.text('テスト用の失敗'), findsOneWidget);
  });

  testWidgets('ほかで消されたルーティン（404）は、その旨を出して一覧を取り直す', (tester) async {
    final env = await _pump(
      tester,
      routines: [_routine(1, '通院'), _routine(2, '散歩')],
    );

    // ほかのタブで消された
    env.routines.removeAt(0);
    await _tap(tester, 'routine-skip-1');
    expect(find.text('すでに削除されています'), findsOneWidget);
    expect(find.text('通院'), findsNothing);
    expect(find.text('散歩'), findsOneWidget);

    // 編集の保存でも同じ
    await _tap(tester, 'routine-edit-2');
    env.routines.clear();
    await _tap(tester, 'routine-save');
    expect(find.text('すでに削除されています'), findsOneWidget);
    expect(find.text('ルーティンはまだありません'), findsOneWidget);

    // そのほかの失敗は、サーバの文を出す（一覧はそのまま）
    env.routines.add(_routine(3, '習い事'));
    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();
    await tapButton(tester, 'ルーティン');
    env.recordFailure = (_) => errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗');
    await _tap(tester, 'routine-skip-3');
    expect(find.text('テスト用の失敗'), findsOneWidget);
    expect(find.text('習い事'), findsOneWidget);
  });

  testWidgets('Web 幅（1280）でも、一覧・フォームがはみ出さない', (tester) async {
    await _pump(
      tester,
      width: 1280,
      routines: [
        _routine(
          1,
          'とても長い名前のルーティン' * 10,
          place: '場所' * 60,
          start: '10:00',
          end: '11:00',
        ),
      ],
    );
    expect(tester.takeException(), isNull);
    await _tap(tester, 'routine-edit-1');
    expect(tester.takeException(), isNull);
    expectScreen('ルーティン設定');
  });
}
