import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/generated/api.dart';

const memoTextMaxLength = 255;

/// 本文を編集したあとの、チェック済みの行番号。
///
/// チェックは行番号で持つので、行の追加・削除でずれる。同じ文の行どうしを、チェックの無い行も含めて
/// 上から出てきた順に対応させ、チェック済みだった行の相手に引き継ぐ（相手が無いものは外す）。
List<int> carryChecks(Memo before, String newText) {
  final newLines = newText.split('\n');
  final taken = <int>{};
  final carried = <int>[];
  for (final (line, text) in before.memoText.split('\n').indexed) {
    final match = [
      for (final (i, other) in newLines.indexed)
        if (other == text && !taken.contains(i)) i,
    ].firstOrNull;
    if (match == null) continue;
    taken.add(match);
    if (before.checkedLines.contains(line)) carried.add(match);
  }
  return carried..sort();
}

/// メモの一覧（新しい順）。取り直すときは `ref.invalidate(memosProvider)`。
final memosProvider =
    AsyncNotifierProvider.autoDispose<MemosController, List<Memo>>(
      MemosController.new,
    );

/// 作成・編集・行チェック・削除。API の応答で一覧を差し替える（取り直さない）。失敗はそのまま投げる。
/// 一覧の取得に失敗したままでも作成でき、そのときだけ一覧を取り直す。
class MemosController extends AsyncNotifier<List<Memo>> {
  MemosClient get _api => ref.read(apiProvider).memos;
  List<Memo> get _current => state.value ?? const [];

  @override
  Future<List<Memo>> build() async =>
      (await ref.watch(apiProvider).memos.listMemos()).items;

  Future<void> create(String text) async {
    final created = await _api.createMemo(body: MemoCreate(memoText: text));
    // 一覧を取得できていないときは、作った1件だけの一覧にせず、取り直す
    if (state.hasValue) {
      state = AsyncData([created, ..._current]);
    } else {
      ref.invalidateSelf();
    }
  }

  /// 本文を変える。チェックは、同じ文の行に引き継ぐ。
  Future<void> edit(Memo memo, String text) => _update(
    memo,
    MemoUpdate(memoText: text, checkedLines: carryChecks(memo, text)),
  );

  /// [line] 行目（0始まり）のチェックを付ける／外す。
  Future<void> setChecked(Memo memo, int line, {required bool checked}) =>
      _update(
        memo,
        MemoUpdate(
          checkedLines: [
            for (final other in memo.checkedLines)
              if (other != line) other,
            if (checked) line,
          ],
        ),
      );

  Future<void> remove(int id) async {
    await _api.deleteMemo(memoId: id);
    state = AsyncData([
      for (final memo in _current)
        if (memo.id != id) memo,
    ]);
  }

  Future<void> _update(Memo memo, MemoUpdate body) async {
    final saved = await _api.updateMemo(memoId: memo.id, body: body);
    state = AsyncData([
      for (final other in _current) other.id == saved.id ? saved : other,
    ]);
  }
}
