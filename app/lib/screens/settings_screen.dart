import 'package:flutter/foundation.dart';
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../auth/auth_service.dart';
import '../auth/session_controller.dart';
import '../profile/profile_providers.dart';
import '../routing/app_router.dart';
import '../settings/settings_providers.dart';
import '../theme/app_theme.dart';
import '../widgets/app_frame.dart';
import '../widgets/async_value_view.dart';
import '../widgets/calendar_integration_section.dart';
import '../widgets/confirm_dialog.dart';
import '../widgets/form_field_frame.dart';

/// カレンダー連携から戻ってきたときの結果（`/settings?integration=…`）と、知らせる文。
const _integrationResults = {
  'connected': 'カレンダーと連携しました',
  'denied': '連携をキャンセルしました',
  'error': '連携できませんでした。もう一度お試しください',
};

/// 2.2.6 アカウント・設定画面。
class SettingsScreen extends ConsumerStatefulWidget {
  const SettingsScreen({super.key, this.integrationResult});

  static const title = 'アカウント・設定';

  /// カレンダー連携の結果（連携先の同意画面から戻ってきたときだけ）
  final String? integrationResult;

  @override
  ConsumerState<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends ConsumerState<SettingsScreen> {
  @override
  void initState() {
    super.initState();
    if (widget.integrationResult == null) return;
    // 連携できたときは、サーバが「カレンダー予定の利用に同意」をオンにしている。前に取得した設定を使わない
    if (widget.integrationResult == 'connected') {
      ref.invalidate(settingsProvider);
    }
    final message = _integrationResults[widget.integrationResult];
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (message != null) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(message)));
      }
      // 再読み込みで二重に知らせないよう、クエリを消す
      context.replace(AppRoutes.settings);
    });
  }

  @override
  Widget build(BuildContext context) {
    return AppFrame(
      title: SettingsScreen.title,
      onBack: () => context.go(AppRoutes.home),
      child: AsyncValueView(
        value: ref.watch(settingsProvider),
        onRetry: () => ref.invalidate(settingsProvider),
        // 取り直したら、その値で入力を始め直す
        builder: (data) => _SettingsForm(key: ObjectKey(data), data: data),
      ),
    );
  }
}

/// 「保存」でまとめて送る区分。変わった区分だけを、それぞれの API へ送る。
enum _Section { priority, points, privacy, notification }

class _SettingsForm extends ConsumerStatefulWidget {
  const _SettingsForm({super.key, required this.data});

  final SettingsData data;

  @override
  ConsumerState<_SettingsForm> createState() => _SettingsFormState();
}

class _SettingsFormState extends ConsumerState<_SettingsForm> {
  // 区分ごとに、いまの入力と、サーバに保存されている値（_saved〜）を持つ
  late PriorityCondition _priority = widget.data.profile.priorityCondition;
  late PriorityCondition _savedPriority = _priority;

  late Set<PointProgramProgramCode> _programs = {
    for (final program in widget.data.programs)
      if (program.isEnabled) program.programCode,
  };
  late Set<PointProgramProgramCode> _savedPrograms = _programs;

  late Set<Consent> _consents = {
    if (widget.data.privacy.memoUsageConsent) Consent.memo,
    if (widget.data.privacy.locationUsageConsent) Consent.location,
    if (widget.data.privacy.calendarUsageConsent) Consent.calendar,
  };
  late Set<Consent> _savedConsents = _consents;

  late bool _notification = widget.data.notification.notificationEnabled;
  late bool _savedNotification = _notification;

  /// 保存・全端末ログアウト・退会の送信中（全体を押せなくする）
  bool _busy = false;

  /// 保存に失敗した区分と、その下に出す文
  final _errors = <_Section, String>{};

  Set<_Section> get _changed => {
    if (_priority != _savedPriority) _Section.priority,
    if (!setEquals(_programs, _savedPrograms)) _Section.points,
    if (!setEquals(_consents, _savedConsents)) _Section.privacy,
    if (_notification != _savedNotification) _Section.notification,
  };

  /// 結果を知らせる。前の知らせが残っていたら、すぐに入れ替える
  void _snack(String message) => ScaffoldMessenger.of(context)
    ..removeCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));

  /// 区分を1つ保存する。成功したら、保存済みの値を入れ替える。
  Future<void> _send(_Section section) async {
    final api = ref.read(apiProvider);
    switch (section) {
      case _Section.priority:
        final priority = _priority;
        await api.profile.updateProfile(
          body: ProfileUpdate(priorityCondition: priority),
        );
        _savedPriority = priority;
      case _Section.points:
        final programs = _programs;
        await api.settings.updatePointPrograms(
          body: PointProgramUpdate(
            enabledProgramCodes: [
              for (final code in PointProgramProgramCode.values)
                if (programs.contains(code))
                  PointProgramUpdateEnabledProgramCodesItem.fromJson(
                    code.toJson(),
                  ),
            ],
          ),
        );
        _savedPrograms = programs;
      case _Section.privacy:
        final consents = _consents;
        await api.settings.updatePrivacySettings(
          body: PrivacySettings(
            memoUsageConsent: consents.contains(Consent.memo),
            locationUsageConsent: consents.contains(Consent.location),
            calendarUsageConsent: consents.contains(Consent.calendar),
          ),
        );
        _savedConsents = consents;
      case _Section.notification:
        final enabled = _notification;
        await api.settings.updateNotificationSettings(
          body: NotificationSettingsUpdate(notificationEnabled: enabled),
        );
        _savedNotification = enabled;
    }
  }

  /// 変わった区分だけを保存する。失敗した区分は、その下に理由を出して、保存前の値に戻す。
  Future<void> _save() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _errors.clear();
    });
    for (final section in _changed) {
      try {
        await _send(section);
      } on Object catch (error) {
        final failure = ApiException.from(error);
        // ログインが切れていたら、ログイン画面へ移る（共通の処理）
        if (failure.kind == ApiErrorKind.unauthorized) return;
        _errors[section] = failure.message;
      }
      if (!mounted) return;
    }
    if (_errors.isEmpty) {
      _snack('保存しました');
      ref.invalidate(settingsProvider);
      return;
    }
    setState(() {
      _busy = false;
      _priority = _savedPriority;
      _programs = _savedPrograms;
      _consents = _savedConsents;
      _notification = _savedNotification;
    });
  }

  /// 確認してから [request] を送り、成功したらこの端末のログイン情報も消してログイン画面へ移る。
  Future<void> _leave(
    String question,
    Future<void> Function(AccountClient account) request, {
    String? done,
    String? failed,
    String? expired,
  }) async {
    if (_busy || !await confirmDialog(context, question) || !mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    final session = ref.read(sessionControllerProvider.notifier);
    setState(() => _busy = true);
    try {
      await request(ref.read(apiProvider).account);
    } on Object catch (error) {
      if (!mounted) return;
      setState(() => _busy = false);
      final failure = ApiException.from(error);
      if (failure.kind != ApiErrorKind.unauthorized) {
        _snack(failed ?? failure.message);
      } else if (expired != null) {
        // ログイン画面へ移るので、この画面ではなくアプリ全体の知らせとして出す
        messenger.showSnackBar(SnackBar(content: Text(expired)));
      }
      return;
    }
    await session.signedOutElsewhere();
    if (done != null) messenger.showSnackBar(SnackBar(content: Text(done)));
  }

  Future<void> _logout() async {
    try {
      await ref.read(sessionControllerProvider.notifier).signOut();
    } on AuthFailure catch (failure) {
      if (mounted) _snack(failure.message);
    }
  }

  /// チェックボックスの行。[values] に [value] を出し入れする。
  Widget _check<T>(
    String key,
    Set<T> values,
    T value,
    void Function(Set<T> next) onChanged, {
    required String title,
    String? subtitle,
  }) => CheckboxListTile(
    key: Key(key),
    value: values.contains(value),
    onChanged: _busy
        ? null
        : (checked) => setState(
            () => onChanged(
              checked ?? false
                  ? {...values, value}
                  : values.difference({value}),
            ),
          ),
    title: Text(title),
    subtitle: subtitle == null ? null : Text(subtitle),
    controlAffinity: ListTileControlAffinity.leading,
    contentPadding: EdgeInsets.zero,
    dense: true,
  );

  /// 区分の見出しと中身。保存に失敗していたら、下に理由を出す。
  List<Widget> _section(
    String title,
    List<Widget> children, [
    _Section? id,
  ]) => [
    const SizedBox(height: 16),
    Semantics(
      header: true,
      child: Text(title, style: const TextStyle(fontWeight: FontWeight.w600)),
    ),
    const SizedBox(height: 4),
    ...children,
    if (_errors[id] case final message?) FieldErrorText(message),
  ];

  @override
  Widget build(BuildContext context) {
    final danger = OutlinedButton.styleFrom(
      foregroundColor: AppColors.danger,
      side: const BorderSide(color: AppColors.danger),
    );
    // ラジオボタン・チェックボックスの行（ListTile）は、押したときの効果を描く土台が要る
    return Material(
      type: MaterialType.transparency,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          OutlinedButton(
            key: const Key('settings-profile-edit'),
            onPressed: () => context.go(AppRoutes.profileEdit),
            child: const Text('プロファイル編集'),
          ),
          ..._section('優先条件', [
            RadioGroup<PriorityCondition>(
              groupValue: _priority,
              onChanged: (condition) {
                if (condition != null && !_busy) {
                  setState(() => _priority = condition);
                }
              },
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final condition in PriorityCondition.values)
                    RadioListTile<PriorityCondition>(
                      key: Key('settings-priority-${condition.name}'),
                      value: condition,
                      enabled: !_busy,
                      title: Text(priorityConditionLabel(condition)),
                      contentPadding: EdgeInsets.zero,
                      dense: true,
                    ),
                ],
              ),
            ),
          ], _Section.priority),
          ..._section('ポイントプログラム設定', [
            for (final program in widget.data.programs)
              _check(
                'settings-point-${program.programCode.name}',
                _programs,
                program.programCode,
                (next) => _programs = next,
                title: program.programName,
                subtitle: _chainsOf(program),
              ),
          ], _Section.points),
          ..._section('カレンダー連携', const [CalendarIntegrationSection()]),
          ..._section('プライバシー設定', [
            for (final consent in Consent.values)
              _check(
                'settings-privacy-${consent.name}',
                _consents,
                consent,
                (next) => _consents = next,
                title: consent.label,
              ),
          ], _Section.privacy),
          ..._section('通知設定', [
            _check(
              'settings-notification',
              {if (_notification) true},
              true,
              (next) => _notification = next.isNotEmpty,
              title: '通知を受け取る（準備中：通知は配信されません）',
            ),
          ], _Section.notification),
          const SizedBox(height: 16),
          FilledButton(
            key: const Key('settings-save'),
            // 変更があるときだけ押せる
            onPressed: _busy || _changed.isEmpty ? null : _save,
            child: const Text('保存'),
          ),
          const SizedBox(height: 24),
          OutlinedButton(
            key: const Key('settings-logout'),
            onPressed: _busy ? null : _logout,
            child: const Text('ログアウト'),
          ),
          const SizedBox(height: 8),
          OutlinedButton(
            key: const Key('settings-logout-all'),
            onPressed: _busy
                ? null
                : () => _leave(
                    'すべての端末からログアウトしますか？',
                    (account) => account.logoutAllDevices(),
                  ),
            child: const Text('全端末ログアウト'),
          ),
          const SizedBox(height: 8),
          OutlinedButton(
            key: const Key('settings-delete-account'),
            style: danger,
            onPressed: _busy
                ? null
                : () => _leave(
                    '本当に退会しますか？この操作は取り消せません',
                    (account) => account.deleteAccount(
                      options: Options(connectTimeout: apiRevokeConnectTimeout),
                    ),
                    done: '退会しました',
                    // データが一部だけ消えていることがあるので、やり直しを促す
                    failed: '退会を完了できませんでした。もう一度お試しください',
                    // 何も消えていない。全端末ログアウトの 401 は、目的を果たしているので知らせない
                    expired: 'ログインの有効期限が切れたため、退会できませんでした。ログインし直して、もう一度お試しください',
                  ),
            child: const Text('退会'),
          ),
        ],
      ),
    );
  }
}

/// ポイントが貯まる主な店（先頭の3つ）。
String? _chainsOf(PointProgram program) {
  final chains = program.storeChains ?? const [];
  if (chains.isEmpty) return null;
  return chains.take(3).join('・') + (chains.length > 3 ? ' ほか' : '');
}
