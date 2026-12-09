import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../routines/routine_providers.dart';
import '../routing/app_router.dart';
import '../theme/app_theme.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/confirm_dialog.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/load_error_view.dart';

/// 2.2.4 ルーティン設定画面。一覧と、登録・編集のフォームを切り替えて出す。
class RoutinesScreen extends ConsumerStatefulWidget {
  const RoutinesScreen({super.key});

  static const title = 'ルーティン設定';

  @override
  ConsumerState<RoutinesScreen> createState() => _RoutinesScreenState();
}

class _RoutinesScreenState extends ConsumerState<RoutinesScreen> {
  /// フォームを開いているか。[_editing] が null なら新規登録
  bool _formOpen = false;
  Routine? _editing;

  /// 削除・スキップを実行中のルーティン（その行のボタンを押せなくする）
  final _busy = <int>{};

  /// 結果を知らせる。前の知らせが残っていたら、すぐに入れ替える
  void _snack(String message) => ScaffoldMessenger.of(context)
    ..removeCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));

  /// 行の操作（削除・スキップ）を実行する。失敗は SnackBar で知らせる。
  Future<void> _run(
    Routine routine,
    Future<void> Function(RoutinesController controller) action,
    String done,
  ) async {
    // 同じフレームの2回目も止める（二重送信を防ぐ）
    if (!_busy.add(routine.id)) return;
    setState(() {});
    try {
      await action(ref.read(routinesProvider.notifier));
      if (mounted) _snack(done);
    } on Object catch (error) {
      if (mounted) _onGone(ApiException.from(error));
    }
    if (mounted) setState(() => _busy.remove(routine.id));
  }

  /// 失敗を知らせる。ほかの画面・タブで消されていたら、一覧を取り直す。
  void _onGone(ApiException failure) {
    if (failure.kind == ApiErrorKind.unauthorized) return;
    if (failure.kind == ApiErrorKind.notFound) {
      _snack('すでに削除されています');
      ref.invalidate(routinesProvider);
    } else {
      _snack(failure.message);
    }
  }

  Future<void> _delete(Routine routine) async {
    if (!await confirmDialog(context, '本当に削除しますか？') || !mounted) return;
    await _run(routine, (c) => c.remove(routine.id), '削除しました');
  }

  void _closeForm({ApiException? gone}) {
    setState(() => _formOpen = false);
    if (gone != null) _onGone(gone);
  }

  @override
  Widget build(BuildContext context) {
    // フォームを開いている間も一覧を持ち続ける（保存の応答で差し替えるため）
    final routines = ref.watch(routinesProvider);
    return AppFrame(
      title: RoutinesScreen.title,
      onBack: () => context.go(AppRoutes.home),
      child: _formOpen
          ? _RoutineForm(
              routine: _editing,
              onCancel: _closeForm,
              onSaved: () {
                _closeForm();
                _snack('保存しました');
              },
              onGone: (failure) => _closeForm(gone: failure),
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                AsyncValueView(
                  value: routines,
                  onRetry: () => ref.invalidate(routinesProvider),
                  builder: _buildList,
                ),
                const SizedBox(height: 16),
                FilledButton(
                  key: const Key('routine-new'),
                  // 取得中だけ押せない。取得に失敗していても登録できる（保存のあとに取り直す）
                  onPressed: routines.isLoading
                      ? null
                      : () => setState(() {
                          _editing = null;
                          _formOpen = true;
                        }),
                  child: const Text('新規登録'),
                ),
              ],
            ),
    );
  }

  Widget _buildList(List<Routine> routines) {
    if (routines.isEmpty) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 16),
        child: Text(
          'ルーティンはまだありません',
          style: TextStyle(color: AppColors.textMuted),
        ),
      );
    }
    final small = OutlinedButton.styleFrom(
      minimumSize: const Size(0, 36),
      padding: const EdgeInsets.symmetric(horizontal: 12),
    );
    final danger = small.copyWith(
      foregroundColor: const WidgetStatePropertyAll(AppColors.danger),
      side: const WidgetStatePropertyAll(BorderSide(color: AppColors.danger)),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final routine in routines)
          Container(
            key: Key('routine-${routine.id}'),
            margin: const EdgeInsets.only(bottom: 8),
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: AppColors.surface,
              border: Border.all(color: AppColors.border),
              borderRadius: BorderRadius.circular(AppSizes.radiusSmall),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  routine.routineName,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
                Text(
                  [
                    routine.startTime == null
                        ? '時刻なし（計画には入りません）'
                        : '${routine.startTime}–${routine.endTime}',
                    if (routine.locationName case final place?) '@$place',
                  ].join('　'),
                  style: const TextStyle(color: AppColors.textMuted),
                ),
                if (routine.skippedToday)
                  const Text(
                    '今日はスキップ',
                    style: TextStyle(color: AppColors.danger, fontSize: 13),
                  ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 4,
                  children: [
                    OutlinedButton(
                      key: Key('routine-edit-${routine.id}'),
                      style: small,
                      // スキップの保存中に開くと、遅れて届いた応答が編集後の内容を古い内容で上書きする
                      onPressed: _busy.contains(routine.id)
                          ? null
                          : () {
                              if (_busy.contains(routine.id)) return;
                              setState(() {
                                _editing = routine;
                                _formOpen = true;
                              });
                            },
                      child: const Text('編集'),
                    ),
                    OutlinedButton(
                      key: Key('routine-delete-${routine.id}'),
                      style: danger,
                      onPressed: _busy.contains(routine.id)
                          ? null
                          : () => _delete(routine),
                      child: const Text('削除'),
                    ),
                    OutlinedButton(
                      key: Key('routine-skip-${routine.id}'),
                      style: small,
                      onPressed: _busy.contains(routine.id)
                          ? null
                          : () => _run(
                              routine,
                              (c) => c.setSkip(
                                routine.id,
                                skipped: !routine.skippedToday,
                              ),
                              routine.skippedToday
                                  ? 'スキップを取り消しました'
                                  : '今日の分をスキップしました',
                            ),
                      child: Text(routine.skippedToday ? 'スキップを取り消す' : 'スキップ'),
                    ),
                  ],
                ),
              ],
            ),
          ),
      ],
    );
  }
}

/// 登録・編集のフォーム。
class _RoutineForm extends ConsumerStatefulWidget {
  const _RoutineForm({
    required this.routine,
    required this.onCancel,
    required this.onSaved,
    required this.onGone,
  });

  /// 編集するルーティン（null なら新規登録）
  final Routine? routine;
  final VoidCallback onCancel;
  final VoidCallback onSaved;

  /// 編集中のルーティンが、すでに消されていた
  final void Function(ApiException failure) onGone;

  @override
  ConsumerState<_RoutineForm> createState() => _RoutineFormState();
}

class _RoutineFormState extends ConsumerState<_RoutineForm> {
  late final _name = TextEditingController(text: widget.routine?.routineName);
  late final _place = TextEditingController(text: widget.routine?.locationName);
  late final _start = TextEditingController(text: widget.routine?.startTime);
  late final _end = TextEditingController(text: widget.routine?.endTime);

  /// 入力欄の下に出すエラー（キーは API の項目名）
  Map<String, String> _errors = const {};

  /// フォームの下に出すエラー（どの項目にも当たらないもの）
  String? _formError;

  /// 通信・サーバの失敗（フォームの下に出し、再試行できる）
  ApiException? _failure;
  bool _saving = false;

  @override
  void dispose() {
    for (final controller in [_name, _place, _start, _end]) {
      controller.dispose();
    }
    super.dispose();
  }

  /// 画面側の入力チェック（サーバと同じ規則）。
  Map<String, String> _validate(String name, String start, String end) {
    const pair = '開始時刻と終了時刻は、両方入力するか、両方空にしてください';
    final startError = validateTimeOfDay(start);
    final endError = validateTimeOfDay(end);
    return {
      if (name.isEmpty) 'routineName': 'ルーティン名を入力してください',
      'startTime':
          ?startError ?? (start.isEmpty && end.isNotEmpty ? pair : null),
      'endTime':
          ?endError ??
          (end.isEmpty && start.isNotEmpty
              ? pair
              : startError == null &&
                    start.isNotEmpty &&
                    start.compareTo(end) >= 0
              ? '終了時刻は開始時刻より後にしてください'
              : null),
    };
  }

  Future<void> _save() async {
    if (_saving) return;
    final name = _name.text.trim();
    final place = _place.text.trim();
    final start = _start.text.trim();
    final end = _end.text.trim();
    final errors = _validate(name, start, end);
    setState(() {
      _errors = errors;
      _formError = null;
      _failure = null;
      _saving = errors.isEmpty;
    });
    if (errors.isNotEmpty) return;
    try {
      await ref
          .read(routinesProvider.notifier)
          .save(
            widget.routine?.id,
            RoutineInput(
              routineName: name,
              locationName: place.isEmpty ? null : place,
              startTime: start.isEmpty ? null : start,
              endTime: end.isEmpty ? null : end,
            ),
          );
      if (mounted) widget.onSaved();
      return;
    } on Object catch (error) {
      if (!mounted) return;
      final failure = ApiException.from(error);
      switch (failure.kind) {
        // ログイン切れは、共通の仕組みがログイン画面へ送る
        case ApiErrorKind.unauthorized:
          break;
        case ApiErrorKind.notFound:
          widget.onGone(failure);
          return;
        case ApiErrorKind.validation:
          const fields = {
            'routineName',
            'locationName',
            'startTime',
            'endTime',
          };
          final known = {
            for (final MapEntry(:key, :value) in failure.fieldErrors.entries)
              if (fields.contains(key)) key: value,
          };
          setState(() {
            _errors = known;
            _formError = known.isEmpty ? failure.message : null;
          });
        default:
          setState(() => _failure = failure);
      }
    }
    setState(() => _saving = false);
  }

  Widget _field(
    String label,
    String field,
    TextEditingController controller,
    String key, {
    bool required = false,
    int? maxLength,
    String? hintText,
  }) => FormFieldFrame(
    label: label,
    required: required,
    errorText: _errors[field],
    child: TextField(
      key: Key(key),
      controller: controller,
      maxLength: maxLength,
      decoration: InputDecoration(hintText: hintText, counterText: ''),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final failure = _failure;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(
          widget.routine == null ? '新規登録' : '編集',
          style: const TextStyle(fontWeight: FontWeight.w600),
        ),
        const SizedBox(height: 12),
        _field(
          'ルーティン名',
          'routineName',
          _name,
          'routine-name',
          required: true,
          maxLength: routineNameMaxLength,
        ),
        _field(
          '場所',
          'locationName',
          _place,
          'routine-place',
          maxLength: routinePlaceMaxLength,
        ),
        _field('開始時刻', 'startTime', _start, 'routine-start', hintText: 'HH:mm'),
        _field('終了時刻', 'endTime', _end, 'routine-end', hintText: 'HH:mm'),
        if (_formError case final message?) FieldErrorText(message),
        if (failure != null && !_saving)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: LoadErrorView(message: failure.message, onRetry: _save),
          ),
        const SizedBox(height: 8),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(
                onPressed: _saving ? null : widget.onCancel,
                child: const Text('キャンセル'),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: FilledButton(
                key: const Key('routine-save'),
                onPressed: _saving ? null : _save,
                child: Text(_saving ? '保存しています…' : '保存'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}
