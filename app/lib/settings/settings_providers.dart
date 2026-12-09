import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/generated/api.dart';

/// アカウント・設定画面に出す値（4つの API の結果）。
typedef SettingsData = ({
  Profile profile,
  PrivacySettings privacy,
  List<PointProgram> programs,
  NotificationSettings notification,
});

/// 設定をまとめて取得する。取り直すときは `ref.invalidate(settingsProvider)`。
final settingsProvider = FutureProvider.autoDispose<SettingsData>((ref) async {
  final api = ref.watch(apiProvider);
  final [profile, privacy, programs, notification] = await Future.wait<Object>([
    api.profile.getProfile(),
    api.settings.getPrivacySettings(),
    api.settings.listPointPrograms(),
    api.settings.getNotificationSettings(),
  ]);
  return (
    profile: profile as Profile,
    privacy: privacy as PrivacySettings,
    programs: (programs as PointProgramList).items,
    notification: notification as NotificationSettings,
  );
});

/// プライバシー設定（同意）の種類。
enum Consent {
  memo('メモの利用に同意'),
  location('位置情報の利用に同意'),
  calendar('カレンダー予定の利用に同意');

  const Consent(this.label);

  /// 画面に出す名前
  final String label;
}
