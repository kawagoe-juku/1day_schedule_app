import 'package:flutter/material.dart';

import '../theme/app_theme.dart';

/// 確認のダイアログ（画面の見本 2.2.10）。「はい」を押したら true。
Future<bool> confirmDialog(BuildContext context, String message) async {
  final ok = await showDialog<bool>(
    context: context,
    builder: (context) => AlertDialog(
      content: Text(message),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context, false),
          child: const Text('いいえ'),
        ),
        FilledButton(
          style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
          onPressed: () => Navigator.pop(context, true),
          child: const Text('はい'),
        ),
      ],
    ),
  );
  return ok ?? false;
}
