import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../memos/memo_providers.dart';
import '../routing/app_router.dart';
import '../theme/app_theme.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/confirm_dialog.dart';
import '../widgets/form_field_frame.dart';
import '../widgets/load_error_view.dart';

/// 2.2.5 メモ・買い物リスト画面。付箋の一覧と、作成・編集のフォームを切り替えて出す。
///
/// Web 版はオフライン保存の対象外。通信に失敗したら、エラーと再試行を出す。
class MemosScreen extends ConsumerStatefulWidget {
  const MemosScreen({super.key});

  static const title = 'メモ・買い物リスト';

  @override
  ConsumerState<MemosScreen> createState() => _MemosScreenState();
}

class _MemosScreenState extends ConsumerState<MemosScreen> {
  /// フォームを開いているか。[_editing] が null なら新規作成
  bool _formOpen = false;
  Memo? _editing;

  /// 行チェック・削除を実行中のメモ（そのメモの操作を押せなくする）
  final _busy = <int>{};

  /// 結果を知らせる。前の知らせが残っていたら、すぐに入れ替える
  void _snack(String message) => ScaffoldMessenger.of(context)
    ..removeCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));

  /// メモの操作（行チェック・削除）を実行する。[done]・[failed] は、結果の知らせ（null なら出さない）。
  Future<void> _run(
    Memo memo,
    Future<void> Function(MemosController controller) action, {
    String? done,
    String? failed,
  }) async {
    // 同じフレームの2回目も止める（二重送信を防ぐ）
    if (!_busy.add(memo.id)) return;
    setState(() {});
    try {
      await action(ref.read(memosProvider.notifier));
      if (mounted && done != null) _snack(done);
    } on Object catch (error) {
      if (mounted) _onFailure(ApiException.from(error), failed);
    }
    if (mounted) setState(() => _busy.remove(memo.id));
  }

  /// 失敗を知らせる。ほかで消された・期限が切れたメモなら、一覧を取り直す。
  void _onFailure(ApiException failure, [String? message]) {
    if (failure.kind == ApiErrorKind.unauthorized) return;
    if (failure.kind == ApiErrorKind.notFound) {
      _snack('このメモはすでに削除されています');
      ref.invalidate(memosProvider);
    } else {
      _snack(message ?? failure.message);
    }
  }

  Future<void> _delete(Memo memo) async {
    if (!await confirmDialog(context, '本当に削除しますか？') || !mounted) return;
    await _run(memo, (c) => c.remove(memo.id), done: '削除しました');
  }

  void _closeForm({ApiException? gone}) {
    setState(() => _formOpen = false);
    if (gone != null) _onFailure(gone);
  }

  @override
  Widget build(BuildContext context) {
    // フォームを開いている間も一覧を持ち続ける（保存の応答で差し替えるため）
    final memos = ref.watch(memosProvider);
    return AppFrame(
      title: MemosScreen.title,
      onBack: () => context.go(AppRoutes.home),
      child: _formOpen
          ? _MemoForm(
              memo: _editing,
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
                  value: memos,
                  onRetry: () => ref.invalidate(memosProvider),
                  builder: _buildList,
                ),
                const SizedBox(height: 16),
                FilledButton(
                  key: const Key('memo-new'),
                  // 取得中だけ押せない。取得に失敗していても作成できる（保存のあとに取り直す）
                  onPressed: memos.isLoading
                      ? null
                      : () => setState(() {
                          _editing = null;
                          _formOpen = true;
                        }),
                  child: const Text('新規作成'),
                ),
              ],
            ),
    );
  }

  Widget _buildList(List<Memo> memos) {
    if (memos.isEmpty) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 16),
        child: Text('メモはまだありません', style: TextStyle(color: AppColors.textMuted)),
      );
    }
    const gap = 12.0;
    final width = MediaQuery.sizeOf(context).width;
    final columns = width >= AppSizes.extraWideBreakpoint
        ? 3
        : width >= AppSizes.wideBreakpoint
        ? 2
        : 1;
    return LayoutBuilder(
      builder: (context, constraints) => Wrap(
        spacing: gap,
        runSpacing: gap,
        children: [
          for (final memo in memos)
            SizedBox(
              width: (constraints.maxWidth - gap * (columns - 1)) / columns,
              child: _buildCard(memo),
            ),
        ],
      ),
    );
  }

  /// 付箋1枚。空でない行ごとにチェックボックスを出す（行番号は、元の本文の添字のまま使う）
  Widget _buildCard(Memo memo) {
    final busy = _busy.contains(memo.id);
    final expires = memo.expiresAt.toUtc().add(const Duration(hours: 9));
    final small = OutlinedButton.styleFrom(
      minimumSize: const Size(0, 32),
      padding: const EdgeInsets.symmetric(horizontal: 10),
      textStyle: const TextStyle(fontSize: 13),
    );
    return Card(
      key: Key('memo-${memo.id}'),
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                OutlinedButton(
                  key: Key('memo-edit-${memo.id}'),
                  style: small,
                  // チェックの保存中に開くと、古いチェックを引き継いで保存してしまう
                  onPressed: busy
                      ? null
                      : () => setState(() {
                          _editing = memo;
                          _formOpen = true;
                        }),
                  child: const Text('編集'),
                ),
                const SizedBox(width: 8),
                OutlinedButton(
                  key: Key('memo-delete-${memo.id}'),
                  style: small.copyWith(
                    foregroundColor: const WidgetStatePropertyAll(
                      AppColors.danger,
                    ),
                    side: const WidgetStatePropertyAll(
                      BorderSide(color: AppColors.danger),
                    ),
                  ),
                  onPressed: busy ? null : () => _delete(memo),
                  child: const Text('削除'),
                ),
              ],
            ),
            for (final (index, line) in memo.memoText.split('\n').indexed)
              if (line.trim().isNotEmpty)
                CheckboxListTile(
                  key: Key('memo-check-${memo.id}-$index'),
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  controlAffinity: ListTileControlAffinity.leading,
                  value: memo.checkedLines.contains(index),
                  onChanged: busy
                      ? null
                      : (checked) => _run(
                          memo,
                          (c) => c.setChecked(
                            memo,
                            index,
                            checked: checked ?? false,
                          ),
                          failed: '保存できませんでした。もう一度お試しください',
                        ),
                  title: Text(
                    line,
                    style: memo.checkedLines.contains(index)
                        ? const TextStyle(
                            color: AppColors.textMuted,
                            decoration: TextDecoration.lineThrough,
                          )
                        : null,
                  ),
                ),
            const SizedBox(height: 4),
            Text(
              '${expires.month}月${expires.day}日に自動で削除されます',
              style: const TextStyle(color: AppColors.textMuted, fontSize: 12),
            ),
          ],
        ),
      ),
    );
  }
}

/// 作成・編集のフォーム。
class _MemoForm extends ConsumerStatefulWidget {
  const _MemoForm({
    required this.memo,
    required this.onCancel,
    required this.onSaved,
    required this.onGone,
  });

  /// 編集するメモ（null なら新規作成）
  final Memo? memo;
  final VoidCallback onCancel;
  final VoidCallback onSaved;

  /// 編集中のメモが、すでに消されていた
  final void Function(ApiException failure) onGone;

  @override
  ConsumerState<_MemoForm> createState() => _MemoFormState();
}

class _MemoFormState extends ConsumerState<_MemoForm> {
  late final _body = TextEditingController(text: widget.memo?.memoText);

  /// 入力欄の下に出すエラー
  String? _error;

  /// 通信・サーバの失敗（フォームの下に出し、再試行できる）
  ApiException? _failure;
  bool _saving = false;

  @override
  void dispose() {
    _body.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving) return;
    // 末尾の空白・空行は保存しない（行番号がずれないよう、先頭はそのまま）
    final text = _body.text.trimRight();
    final blank = text.trim().isEmpty;
    setState(() {
      _error = blank ? 'メモ本文を入力してください' : null;
      _failure = null;
      _saving = !blank;
    });
    if (blank) return;
    try {
      final controller = ref.read(memosProvider.notifier);
      final memo = widget.memo;
      await (memo == null
          ? controller.create(text)
          : controller.edit(memo, text));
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
        // 文字数の数え方の違い（絵文字など）は、サーバの文を出す
        case ApiErrorKind.validation:
          setState(
            () => _error =
                failure.fieldErrors.values.firstOrNull ?? failure.message,
          );
        default:
          setState(() => _failure = failure);
      }
    }
    setState(() => _saving = false);
  }

  @override
  Widget build(BuildContext context) {
    final failure = _failure;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        FormFieldFrame(
          label: 'メモ本文',
          required: true,
          errorText: _error,
          footer: const Text(
            '1行が1品目になります。作成から7日で自動的に削除されます',
            style: TextStyle(color: AppColors.textMuted, fontSize: 13),
          ),
          child: TextField(
            key: const Key('memo-body'),
            controller: _body,
            maxLength: memoTextMaxLength,
            minLines: 5,
            maxLines: 10,
            decoration: const InputDecoration(hintText: '例：卵\nパン\n牛乳'),
          ),
        ),
        if (failure != null && !_saving)
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: LoadErrorView(message: failure.message, onRetry: _save),
          ),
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
                key: const Key('memo-save'),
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
