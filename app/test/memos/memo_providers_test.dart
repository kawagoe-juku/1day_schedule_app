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

    test('同じ文の行が複数あるときは、上から順に対応させる', () {
      expect(carryChecks(_memo('卵\n卵\n卵', [0, 2]), '卵\n卵\n卵'), [0, 1]);
      expect(carryChecks(_memo('卵\n卵', [0, 1]), '卵'), [0]);
    });

    test('本文に無い行番号のチェックは無視する', () {
      expect(carryChecks(_memo('卵', [0, 5]), '卵\nパン'), [0]);
    });
  });
}
