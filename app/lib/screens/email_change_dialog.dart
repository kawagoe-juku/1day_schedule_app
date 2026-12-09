import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../auth/auth_service.dart';
import '../auth/session_controller.dart';
import '../auth/validators.dart';
import '../theme/app_theme.dart';
import '../widgets/form_field_frame.dart';

/// メールアドレスの変更（新しいメールアドレス → 確認コードの2ステップ）。
///
/// 完了すると新しいメールアドレス、キャンセルすると null を返して閉じる。
/// 確認コードを入れる前にやめた場合は、元のメールアドレスのまま使える。
class EmailChangeDialog extends ConsumerStatefulWidget {
  const EmailChangeDialog({super.key, required this.currentEmail});

  final String currentEmail;

  /// 確認コードを再送したあと、次に再送できるようになるまでの時間
  static const resendInterval = Duration(seconds: 30);

  @override
  ConsumerState<EmailChangeDialog> createState() => _EmailChangeDialogState();
}

class _EmailChangeDialogState extends ConsumerState<EmailChangeDialog> {
  final _email = TextEditingController();
  final _code = TextEditingController();

  /// 確認コードを送ったメールアドレス（null なら、まだ送っていない＝ステップ1）
  String? _sentEmail;
  var _submitting = false;
  String? _error;

  /// 再送のあと、次に再送できるようになるまで待つタイマー（null なら再送できる）
  Timer? _resendWait;
  String? _notice;

  @override
  void dispose() {
    _resendWait?.cancel();
    _email.dispose();
    _code.dispose();
    super.dispose();
  }

  Future<void> _next() async {
    if (_submitting) return;
    final sentEmail = _sentEmail;
    final email = _email.text.trim();
    final error = sentEmail != null
        ? AuthValidators.code(_code.text)
        : AuthValidators.email(email) ??
              (email == widget.currentEmail ? '現在と同じメールアドレスです' : null);
    setState(() {
      _error = error;
      _notice = null;
    });
    if (error != null) return;

    final auth = ref.read(authServiceProvider);
    setState(() => _submitting = true);
    try {
      if (sentEmail == null) {
        await auth.requestEmailChange(email: email);
        if (mounted) setState(() => _sentEmail = email);
      } else {
        await auth.confirmEmailChange(code: _code.text.trim());
        if (mounted) Navigator.of(context).pop(sentEmail);
      }
    } on AuthFailure catch (failure) {
      if (mounted) setState(() => _error = failure.message);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  /// 確認コードを送り直す。送ったあと [resendInterval] の間は、続けて送れない。
  Future<void> _resend() async {
    if (_submitting || _resendWait != null) return;
    setState(() {
      _submitting = true;
      _error = null;
      _notice = null;
    });
    try {
      await ref.read(authServiceProvider).resendEmailChangeCode();
      if (!mounted) return;
      setState(() {
        _notice = '確認コードを再送しました';
        _resendWait = Timer(EmailChangeDialog.resendInterval, () {
          if (mounted) setState(() => _resendWait = null);
        });
      });
    } on AuthFailure catch (failure) {
      if (mounted) setState(() => _error = failure.message);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final sentEmail = _sentEmail;
    return AlertDialog(
      backgroundColor: AppColors.surface,
      title: const Text('メールアドレスの変更', style: TextStyle(fontSize: 18)),
      content: SizedBox(
        width: 400,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (sentEmail == null)
              FormFieldFrame(
                label: '新しいメールアドレス',
                required: true,
                errorText: _error,
                child: TextField(
                  key: const Key('email-change-email'),
                  // 送信中は書き換えられないようにする
                  enabled: !_submitting,
                  controller: _email,
                  autofocus: true,
                  keyboardType: TextInputType.emailAddress,
                  autofillHints: const [AutofillHints.email],
                  onSubmitted: (_) => _next(),
                ),
              )
            else ...[
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: Text(
                  '$sentEmail に届いた確認コードを入力してください。',
                  style: const TextStyle(
                    color: AppColors.textMuted,
                    fontSize: 14,
                  ),
                ),
              ),
              FormFieldFrame(
                label: '確認コード',
                required: true,
                errorText: _error,
                child: TextField(
                  key: const Key('email-change-code'),
                  enabled: !_submitting,
                  controller: _code,
                  autofocus: true,
                  keyboardType: TextInputType.number,
                  inputFormatters: [
                    LengthLimitingTextInputFormatter(AuthValidators.codeLength),
                  ],
                  decoration: const InputDecoration(hintText: '6桁'),
                  onSubmitted: (_) => _next(),
                ),
              ),
              if (_notice case final notice?)
                Text(
                  notice,
                  style: const TextStyle(
                    color: AppColors.textMuted,
                    fontSize: 13,
                  ),
                ),
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton(
                  key: const Key('email-resend'),
                  onPressed: _submitting || _resendWait != null
                      ? null
                      : _resend,
                  child: const Text(
                    'コードを再送',
                    style: TextStyle(decoration: TextDecoration.underline),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: _submitting ? null : () => Navigator.of(context).pop(),
          child: const Text('キャンセル'),
        ),
        FilledButton(
          key: const Key('email-change-next'),
          onPressed: _submitting ? null : _next,
          child: Text(_submitting ? '処理中…' : (sentEmail == null ? '次へ' : '変更')),
        ),
      ],
    );
  }
}
