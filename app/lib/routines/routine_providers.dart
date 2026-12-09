import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/generated/api.dart';

const routineNameMaxLength = 255;
const routinePlaceMaxLength = 255;

final _timeOfDay = RegExp(r'^([01][0-9]|2[0-3]):[0-5][0-9]$');

/// 時刻の入力の誤り（無ければ null）。空は可（時刻なしのルーティン）。
String? validateTimeOfDay(String input) =>
    input.isEmpty || _timeOfDay.hasMatch(input)
    ? null
    : 'HH:mm（24時間制）で入力してください';

/// ルーティンの一覧（登録順）。取り直すときは `ref.invalidate(routinesProvider)`。
final routinesProvider =
    AsyncNotifierProvider.autoDispose<RoutinesController, List<Routine>>(
      RoutinesController.new,
    );

/// 登録・更新・削除・スキップ。API の応答で一覧を差し替える（取り直さない）。失敗はそのまま投げる。
class RoutinesController extends AsyncNotifier<List<Routine>> {
  RoutinesClient get _api => ref.read(apiProvider).routines;

  @override
  Future<List<Routine>> build() async =>
      (await ref.watch(apiProvider).routines.listRoutines()).items;

  /// [id] が null なら登録、あれば更新（全体の置き換え）。
  Future<void> save(int? id, RoutineInput input) async {
    final saved = id == null
        ? await _api.createRoutine(body: input)
        : await _api.updateRoutine(routineId: id, body: input);
    _put(saved);
  }

  Future<void> remove(int id) async {
    await _api.deleteRoutine(routineId: id);
    state = AsyncData([
      for (final routine in state.value ?? const <Routine>[])
        if (routine.id != id) routine,
    ]);
  }

  /// 今日の分をスキップする／取り消す。
  Future<void> setSkip(int id, {required bool skipped}) async => _put(
    await _api.setRoutineSkip(
      routineId: id,
      body: RoutineSkipRequest(skipped: skipped),
    ),
  );

  /// 同じ ID の行を差し替える。無ければ末尾に足す。
  ///
  /// 一覧を取得できていないとき（取得に失敗したまま登録した）は、登録した1件だけの一覧にせず、取り直す。
  void _put(Routine saved) {
    if (!state.hasValue) return ref.invalidateSelf();
    final current = state.value ?? const <Routine>[];
    state = AsyncData([
      for (final routine in current) routine.id == saved.id ? saved : routine,
      if (current.every((routine) => routine.id != saved.id)) saved,
    ]);
  }
}
