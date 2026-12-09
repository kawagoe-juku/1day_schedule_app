import 'package:flutter/material.dart';

import '../theme/app_theme.dart';

/// アカウント・設定画面の「カレンダー連携」。
///
/// 連携の処理は WBS 8.1・8.2 で実装する（そのときは、この部品の中身だけを差し替える）。
/// それまでは、押せないボタンだけを出す。API は呼ばない。
class CalendarIntegrationSection extends StatelessWidget {
  const CalendarIntegrationSection({super.key});

  @override
  Widget build(BuildContext context) {
    return const Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        OutlinedButton(
          key: Key('calendar-google'),
          onPressed: null,
          child: Text('Google カレンダー連携（準備中）'),
        ),
        SizedBox(height: 8),
        OutlinedButton(
          key: Key('calendar-outlook'),
          onPressed: null,
          child: Text('Outlook カレンダー連携（準備中）'),
        ),
        SizedBox(height: 4),
        Text(
          'カレンダー連携は準備中です。',
          style: TextStyle(color: AppColors.textMuted, fontSize: 13),
        ),
      ],
    );
  }
}
