import 'package:ai_schedule_app/api/generated/api.dart';
import 'package:ai_schedule_app/memos/memo_providers.dart';
import 'package:flutter_test/flutter_test.dart';

Memo _memo(String text, List<int> checked) => Memo(
  id: 1,
  memoText: text,
  checkedLines: checked,
  createdAt: DateTime.utc(2026, 11, 11),
  updatedAt: DateTime.utc(2026, 11, 11),
  expiresAt: DateTime.utc(2026, 11, 18),
);

void main() {
  group('carryChecks（本文を編集したあとのチェック）', () {
    test('行を足しても・消しても・並べ替えても、同じ文の行に残る', () {
      final memo = _memo('卵\nパン\n牛乳', [1]);
      expect(carryChecks(memo, '卵\nパン\n牛乳'), [1]);
      expect(carryChecks(memo, '米\n卵\nパン\n牛乳'), [2]);
      expect(carryChecks(memo, 'パン\n牛乳'), [0]);
      expect(carryChecks(memo, '牛乳\n卵\n\nパン'), [3]);
    });

    test('文を変えた行・消した行のチェックは外れる', () {
      final memo = _memo('卵\nパン\n牛乳', [0, 2]);
      expect(carryChecks(memo, '卵 6個\nパン\n牛乳'), [1 + 1]);
      expect(carryChecks(memo, 'パン'), isEmpty);
    });

    test('同じ文の行が複数あるときは、チェックの無い行も含めて上から順に対応させる', () {
      final memo = _memo('卵\n卵\n卵', [0, 2]);
      // 本文を変えなければ、チェックは動かない
      expect(carryChecks(memo, '卵\n卵\n卵'), [0, 2]);
      expect(carryChecks(memo, 'パン\n卵\n卵\n卵'), [1, 3]);
      expect(carryChecks(memo, '卵\n卵\nパン\n卵\n卵'), [0, 3]);
      // 行を減らすと、上から残った行に対応する（3つ目は相手が無いので外れる）
      expect(carryChecks(memo, '卵\n卵'), [0]);
      expect(carryChecks(_memo('卵\n卵', [0, 1]), '卵'), [0]);
      expect(carryChecks(_memo('卵\nパン\n卵', [2]), '卵\n卵\nパン'), [1]);
    });

    test('本文に無い行番号のチェックは無視する', () {
      expect(carryChecks(_memo('卵', [0, 5]), '卵\nパン'), [0]);
    });
  });
}
