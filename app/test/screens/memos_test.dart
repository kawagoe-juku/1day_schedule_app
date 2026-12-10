import 'dart:async';

import 'package:ai_schedule_app/widgets/load_error_view.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import '../api/fake_http_adapter.dart';
import '../helpers.dart';

const _path = '/api/memos';

Map<String, Object?> _memo(
  int id,
  String text, {
  List<int> checked = const [],
  String expiresAt = '2026-11-18T12:00:00+09:00',
}) => {
  'id': id,
  'memoText': text,
  'checkedLines': checked,
  'createdAt': '2026-11-11T12:00:00+09:00',
  'updatedAt': '2026-11-11T12:00:00+09:00',
  'expiresAt': expiresAt,
};

/// メモ・買い物リスト画面を直接開く。
Future<TestEnvironment> _pump(
  WidgetTester tester, {
  List<Map<String, Object?>> memos = const [],
  double width = 390,
  void Function(TestEnvironment env)? prepare,
}) {
  final env = TestEnvironment()..addUser(signedIn: true);
  env.memos.addAll(memos);
  prepare?.call(env);
  return pumpApp(tester, env: env, width: width, initialLocation: '/memos');
}

/// 画面の外にあっても、スクロールしてから押す。
Future<void> _tap(WidgetTester tester, String key) async {
  await tester.ensureVisible(find.byKey(Key(key)));
  await tapKey(tester, key);
}

Future<void> _write(WidgetTester tester, String text) async {
  await enter(tester, 'memo-body', text);
  await _tap(tester, 'memo-save');
}

bool? _checked(WidgetTester tester, String key) =>
    tester.widget<CheckboxListTile>(find.byKey(Key(key))).value;

ResponseBody _connectionError(RequestOptions options) =>
    throw DioException.connectionError(
      requestOptions: options,
      reason: 'テスト用の通信エラー',
    );

void main() {
  testWidgets('0件なら、その旨を出す', (tester) async {
    await _pump(tester);
    expectScreen('メモ・買い物リスト');
    expect(find.text('メモはまだありません'), findsOneWidget);
  });

  testWidgets('全件を付箋で出す（IT-122）', (tester) async {
    await _pump(
      tester,
      memos: [for (var i = 1; i <= 20; i++) _memo(i, 'メモ$i')],
    );
    for (var id = 1; id <= 20; id++) {
      expect(find.byKey(Key('memo-$id'), skipOffstage: false), findsOneWidget);
    }
  });

  testWidgets('3行で作成すると、一覧に戻って保存を知らせる（IT-123）', (tester) async {
    final env = await _pump(tester, memos: [_memo(90, '前からあるメモ')]);

    await _tap(tester, 'memo-new');
    await _write(tester, '卵\nパン\n牛乳\n\n');

    // 末尾の空行は送らない
    expect(bodyOf(env.requestsTo(_path, method: 'POST').single), {
      'memoText': '卵\nパン\n牛乳',
    });
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.byKey(const Key('memo-save')), findsNothing);
    for (final line in ['卵', 'パン', '牛乳', '前からあるメモ']) {
      expect(find.text(line), findsOneWidget);
    }
    // 新しいメモが上。一覧は取り直さない（応答で差し替える）
    final newest = tester.getTopLeft(find.text('卵')).dy;
    expect(newest, lessThan(tester.getTopLeft(find.text('前からあるメモ')).dy));
    expect(env.requestsTo(_path), hasLength(1));
  });

  testWidgets('空・空白だけでは保存できない（IT-124）。255文字まで入力でき、サーバの 400 は入力欄の下に出す（IT-125）', (
    tester,
  ) async {
    final env = await _pump(tester);
    await _tap(tester, 'memo-new');

    for (final text in ['', ' \n　\n']) {
      await _write(tester, text);
      expect(find.text('メモ本文を入力してください'), findsOneWidget);
    }
    expect(env.requestsTo(_path, method: 'POST'), isEmpty);

    await enter(tester, 'memo-body', 'あ' * 256);
    final body = tester.widget<TextField>(find.byKey(const Key('memo-body')));
    expect(body.controller!.text.length, 255);

    // 画面の数え方では収まっていても、サーバが断ることがある（絵文字など）
    env.recordFailure = (_) => errorResponse(
      400,
      'VALIDATION_ERROR',
      '入力内容を確認してください',
      {'memoText': '255文字以内で入力してください'},
    );
    await _tap(tester, 'memo-save');
    expect(find.text('255文字以内で入力してください'), findsOneWidget);
    expect(find.byKey(const Key('memo-save')), findsOneWidget);
  });

  testWidgets('絵文字・記号の行も、そのまま保存して出す（IT-126）', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'memo-new');
    await _write(tester, '🥚 卵・6個\n・パン');

    expect(bodyOf(env.requestsTo(_path, method: 'POST').single), {
      'memoText': '🥚 卵・6個\n・パン',
    });
    expect(find.text('🥚 卵・6個'), findsOneWidget);
    expect(find.text('・パン'), findsOneWidget);
  });

  testWidgets('編集すると、本文とチェックの引き継ぎを送る（IT-127）', (tester) async {
    final env = await _pump(
      tester,
      memos: [
        _memo(1, '卵\nパン\n牛乳', checked: [1]),
      ],
    );

    await _tap(tester, 'memo-edit-1');
    final body = tester.widget<TextField>(find.byKey(const Key('memo-body')));
    expect(body.controller!.text, '卵\nパン\n牛乳');
    // 先頭に1行足す：チェックは「パン」の行に残る
    await _write(tester, '米\n卵\nパン\n牛乳');

    expect(bodyOf(env.requestsTo('$_path/1', method: 'PUT').single), {
      'memoText': '米\n卵\nパン\n牛乳',
      'checkedLines': [2],
    });
    expect(find.text('保存しました'), findsOneWidget);
    expect(_checked(tester, 'memo-check-1-2'), isTrue);
    expect(_checked(tester, 'memo-check-1-0'), isFalse);

    // キャンセルは何も送らない
    await _tap(tester, 'memo-edit-1');
    await enter(tester, 'memo-body', '書きかけ');
    await tester.tap(find.widgetWithText(OutlinedButton, 'キャンセル'));
    await tester.pumpAndSettle();
    expect(env.requestsTo('$_path/1', method: 'PUT'), hasLength(1));
    expect(find.text('米'), findsOneWidget);
  });

  testWidgets('行をチェックすると保存し、開き直しても残る。外せる（IT-128）', (tester) async {
    final env = await _pump(tester, memos: [_memo(1, '卵\nパン\n\n牛乳')]);

    // 空行は出さない。行番号は、元の本文のまま（牛乳は 3）
    expect(find.byKey(const Key('memo-check-1-2')), findsNothing);
    expect(find.byKey(const Key('memo-check-1-3')), findsOneWidget);

    await _tap(tester, 'memo-check-1-1');
    List<RequestOptions> puts() => env.requestsTo('$_path/1', method: 'PUT');
    expect(bodyOf(puts().single), {
      'checkedLines': [1],
    });
    expect(_checked(tester, 'memo-check-1-1'), isTrue);
    // 行チェックでは、保存の知らせを出さない
    expect(find.byType(SnackBar), findsNothing);

    await _tap(tester, 'memo-check-1-3');
    expect(bodyOf(puts().last), {
      'checkedLines': [1, 3],
    });

    // 画面を開き直しても、チェックが残っている
    await tester.tap(find.byTooltip('戻る'));
    await tester.pumpAndSettle();
    await tapButton(tester, 'メモ');
    expect(_checked(tester, 'memo-check-1-1'), isTrue);
    expect(_checked(tester, 'memo-check-1-3'), isTrue);

    await _tap(tester, 'memo-check-1-1');
    await _tap(tester, 'memo-check-1-3');
    expect(bodyOf(puts().last), {'checkedLines': <int>[]});
    expect(_checked(tester, 'memo-check-1-1'), isFalse);
  });

  testWidgets('チェックの保存に失敗したら、知らせて表示を戻す', (tester) async {
    final env = await _pump(tester, memos: [_memo(1, '卵\nパン')]);

    env.recordFailure = _connectionError;
    await _tap(tester, 'memo-check-1-0');
    expect(find.text('保存できませんでした。もう一度お試しください'), findsOneWidget);
    expect(_checked(tester, 'memo-check-1-0'), isFalse);

    // もう一度押すと保存できる
    await _tap(tester, 'memo-check-1-0');
    expect(_checked(tester, 'memo-check-1-0'), isTrue);
  });

  testWidgets('チェックの保存中は、そのメモを編集できず、続けて押しても1回だけ送る', (tester) async {
    final env = await _pump(tester, memos: [_memo(1, '卵\nパン')]);

    final reply = Completer<ResponseBody>();
    env.recordFailure = (_) => reply.future;
    final check = find.byKey(const Key('memo-check-1-0'));
    await tester.tap(check);
    await tester.tap(check);
    await tester.pump(const Duration(seconds: 1));
    expect(env.requestsTo('$_path/1', method: 'PUT'), hasLength(1));
    OutlinedButton edit() =>
        tester.widget<OutlinedButton>(find.byKey(const Key('memo-edit-1')));
    expect(edit().onPressed, isNull);

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(edit().onPressed, isNotNull);
  });

  testWidgets('保存中は、ボタンを押しても二重に送らない', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'memo-new');
    await enter(tester, 'memo-body', '卵');

    final reply = Completer<ResponseBody>();
    env.recordFailure = (_) => reply.future;
    final save = find.byKey(const Key('memo-save'));
    await tester.tap(save);
    await tester.pump();
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    await tester.tap(save, warnIfMissed: false);
    await tester.pump(const Duration(seconds: 1));
    expect(env.requestsTo(_path, method: 'POST'), hasLength(1));

    reply.complete(errorResponse(500, 'INTERNAL_ERROR', 'テスト用の失敗'));
    await tester.pumpAndSettle();
    expect(find.text('テスト用の失敗'), findsOneWidget);
  });

  testWidgets('削除は確認してから。「いいえ」なら何もしない（IT-129）', (tester) async {
    final env = await _pump(tester, memos: [_memo(1, '卵'), _memo(2, '電池')]);

    await _tap(tester, 'memo-delete-1');
    expect(find.text('本当に削除しますか？'), findsOneWidget);
    await tester.tap(find.text('いいえ'));
    await tester.pumpAndSettle();
    expect(env.requestsTo('$_path/1', method: 'DELETE'), isEmpty);
    expect(find.text('卵'), findsOneWidget);

    await _tap(tester, 'memo-delete-1');
    await tester.tap(find.text('はい'));
    await tester.pumpAndSettle();
    expect(env.requestsTo('$_path/1', method: 'DELETE'), hasLength(1));
    expect(find.text('削除しました'), findsOneWidget);
    expect(find.text('卵'), findsNothing);
    expect(find.text('電池'), findsOneWidget);
  });

  testWidgets('取得に失敗したら、エラーと再試行を出す', (tester) async {
    final env = await _pump(
      tester,
      memos: [_memo(1, '卵')],
      prepare: (env) => env.recordFailure = _connectionError,
    );

    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);

    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(find.text('卵'), findsOneWidget);
    expect(env.requestsTo(_path), hasLength(2));
  });

  testWidgets('取得に失敗していても新規作成でき、保存のあとに一覧を取り直す', (tester) async {
    final env = await _pump(
      tester,
      memos: [_memo(5, '卵')],
      prepare: (env) => env.recordFailure = _connectionError,
    );
    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);

    await _tap(tester, 'memo-new');
    await _write(tester, '電池');
    expect(find.text('保存しました'), findsOneWidget);
    // 作った1件だけにせず、取り直した一覧を出す
    expect(find.text('卵'), findsOneWidget);
    expect(find.text('電池'), findsOneWidget);
    expect(env.requestsTo(_path, method: 'GET'), hasLength(2));
  });

  testWidgets('保存のあとの取り直しも失敗したら、作った1件だけにせず、エラーと再試行を出す', (tester) async {
    final env = await _pump(
      tester,
      memos: [_memo(5, '卵')],
      prepare: (env) => env.recordFailure = _connectionError,
    );
    await _tap(tester, 'memo-new');
    // 保存は成功し、そのあとの一覧の取得が失敗する
    env.recordFailure = (_) {
      env.recordFailure = _connectionError;
      return FakeHttpAdapter.jsonResponse(201, _memo(9, '電池'));
    };
    await _write(tester, '電池');
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('電池'), findsNothing);
    expect(find.text(LoadErrorView.defaultMessage), findsOneWidget);
    expect(find.text(LoadErrorView.retryLabel), findsOneWidget);
  });

  testWidgets('保存で通信できなければ、フォームの下にエラーと再試行を出す。入力は残る', (tester) async {
    final env = await _pump(tester);
    await _tap(tester, 'memo-new');

    env.recordFailure = _connectionError;
    await _write(tester, '卵\nパン');
    expect(find.textContaining('通信できませんでした'), findsOneWidget);
    final body = tester.widget<TextField>(find.byKey(const Key('memo-body')));
    expect(body.controller!.text, '卵\nパン');

    await tester.tap(find.text(LoadErrorView.retryLabel));
    await tester.pumpAndSettle();
    expect(env.requestsTo(_path, method: 'POST'), hasLength(2));
    expect(find.text('保存しました'), findsOneWidget);
    expect(find.text('パン'), findsOneWidget);
  });

  testWidgets('ほかで消された・期限が切れたメモ（404）は、その旨を出して一覧を取り直す', (tester) async {
    final env = await _pump(tester, memos: [_memo(1, '卵'), _memo(2, '電池')]);

    env.memos.removeWhere((memo) => memo['id'] == 1);
    await _tap(tester, 'memo-check-1-0');
    expect(find.text('このメモはすでに削除されています'), findsOneWidget);
    expect(find.text('卵'), findsNothing);
    expect(find.text('電池'), findsOneWidget);

    // 編集の保存でも同じ
    await _tap(tester, 'memo-edit-2');
    env.memos.clear();
    await _write(tester, '電池 2本');
    expect(find.text('このメモはすでに削除されています'), findsOneWidget);
    expect(find.text('メモはまだありません'), findsOneWidget);
  });

  testWidgets('自動で削除される日を、日本時間で出す', (tester) async {
    await _pump(
      tester,
      // UTC では 11/30 の 15:30。日本時間では 12/1
      memos: [_memo(1, '卵', expiresAt: '2026-11-30T15:30:00Z')],
    );
    expect(find.text('12月1日に自動で削除されます'), findsOneWidget);
  });

  testWidgets('Web 幅（1280）では付箋を横に並べ、はみ出さない', (tester) async {
    await _pump(
      tester,
      width: 1280,
      memos: [_memo(1, '長い行' * 60), _memo(2, '卵\nパン'), _memo(3, '電池')],
    );
    expect(tester.takeException(), isNull);
    final first = tester.getTopLeft(find.byKey(const Key('memo-1')));
    final second = tester.getTopLeft(find.byKey(const Key('memo-2')));
    expect(second.dx, greaterThan(first.dx));
    expect(second.dy, first.dy);

    await _tap(tester, 'memo-edit-1');
    expect(tester.takeException(), isNull);
    expectScreen('メモ・買い物リスト');
  });
}
