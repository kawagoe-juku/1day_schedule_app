import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/api_exception.dart';
import '../api/generated/api.dart';
import '../integrations/integration_providers.dart';
import '../plans/plan_providers.dart';
import '../theme/app_theme.dart';
import 'async_value_view.dart';
import 'confirm_dialog.dart';
import 'form_field_frame.dart';
import 'open_url.dart';

const _names = {
  CalendarProvider.google: 'Google カレンダー',
  CalendarProvider.outlook: 'Outlook カレンダー',
};

/// 日本時間の「M月D日」。
String _monthDay(DateTime time) {
  final jst = time.toUtc().add(const Duration(hours: 9));
  return '${jst.month}月${jst.day}日';
}

/// アカウント・設定画面の「カレンダー連携」。連携先ごとに、状態と「連携・再連携・解除」を出す。
///
/// 「連携」を押すと、連携先の同意画面へ移る（アプリを離れる）。同意のあとは設定画面に戻り、
/// 結果は設定画面が知らせる（`/settings?integration=…`）。
class CalendarIntegrationSection extends ConsumerStatefulWidget {
  const CalendarIntegrationSection({super.key});

  @override
  ConsumerState<CalendarIntegrationSection> createState() =>
      _CalendarIntegrationSectionState();
}

class _CalendarIntegrationSectionState
    extends ConsumerState<CalendarIntegrationSection> {
  /// 連携の開始・解除の送信中（どのボタンも押せなくする）
  bool _busy = false;

  /// 失敗した連携先と、その下に出す文
  final _errors = <CalendarProvider, String>{};

  /// 失敗を、その連携先の下に出す。ログイン切れは共通の処理（ログイン画面へ移る）に任せる。
  void _failed(CalendarProvider provider, Object error) {
    if (!mounted) return;
    final failure = ApiException.from(error);
    setState(() {
      _busy = false;
      if (failure.kind != ApiErrorKind.unauthorized) {
        _errors[provider] = failure.kind == ApiErrorKind.featureDisabled
            ? '現在ご利用いただけません'
            : failure.message;
      }
    });
  }

  Future<void> _connect(CalendarProvider provider) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _errors.remove(provider);
    });
    try {
      final start = await ref
          .read(apiProvider)
          .calendar
          .startIntegration(provider: provider);
      // 応答を待つ間に設定画面を離れていたら、同意画面へは移らない
      if (!mounted) return;
      ref.read(openUrlProvider)(start.authorizationUrl);
    } on Object catch (error) {
      return _failed(provider, error);
    }
    // 同意画面へ移るまでの間に、もう一度押せないようにする（押すと、先の連携が無効になる）。
    // ブラウザの「戻る」で戻ってきたときのために、少し待ってから押せるように戻す
    await Future<void>.delayed(const Duration(seconds: 5));
    if (mounted) setState(() => _busy = false);
  }

  Future<void> _disconnect(CalendarProvider provider) async {
    if (_busy ||
        !await confirmDialog(
          context,
          '${_names[provider]}の連携を解除しますか？解除すると、取り込んだ予定も消えます',
        ) ||
        !mounted) {
      return;
    }
    final messenger = ScaffoldMessenger.of(context);
    setState(() {
      _busy = true;
      _errors.remove(provider);
    });
    try {
      await ref
          .read(apiProvider)
          .calendar
          .deleteIntegration(
            provider: provider,
            options: Options(connectTimeout: apiRevokeConnectTimeout),
          );
    } on Object catch (error) {
      return _failed(provider, error);
    }
    if (!mounted) return;
    setState(() => _busy = false);
    ref.invalidate(integrationsProvider);
    messenger
      ..removeCurrentSnackBar()
      ..showSnackBar(const SnackBar(content: Text('連携を解除しました')));
  }

  List<Widget> _row(Integration integration) {
    final provider = integration.provider;
    final name = _names[provider]!;
    final key = 'calendar-${provider.name}';
    final connect = OutlinedButton(
      key: Key(key),
      onPressed: _busy ? null : () => _connect(provider),
      child: Text(
        integration.status == IntegrationStatus.error ? '再連携' : '$nameと連携',
      ),
    );
    final disconnect = OutlinedButton(
      key: Key('$key-disconnect'),
      onPressed: _busy ? null : () => _disconnect(provider),
      child: const Text('連携を解除'),
    );
    final connectedAt = integration.connectedAt;
    final lastSyncedAt = integration.lastSyncedAt;
    return [
      Text(name),
      switch (integration.status) {
        IntegrationStatus.notConnected => const Text(
          '未連携',
          style: TextStyle(color: AppColors.textMuted, fontSize: 13),
        ),
        IntegrationStatus.connected => Text(
          [
            connectedAt == null ? '連携中' : '連携中（${_monthDay(connectedAt)}から）',
            if (lastSyncedAt != null)
              '最終取得 ${_monthDay(lastSyncedAt)} ${hhmm(lastSyncedAt)}',
          ].join('・'),
          style: const TextStyle(color: AppColors.textMuted, fontSize: 13),
        ),
        IntegrationStatus.error => const Text(
          '連携が切れました。もう一度連携してください',
          style: TextStyle(color: AppColors.danger, fontSize: 13),
        ),
      },
      const SizedBox(height: 4),
      if (integration.status != IntegrationStatus.connected) connect,
      if (integration.status == IntegrationStatus.error)
        const SizedBox(height: 8),
      if (integration.status != IntegrationStatus.notConnected) disconnect,
      if (_errors[provider] case final message?) FieldErrorText(message),
      const SizedBox(height: 12),
    ];
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        AsyncValueView(
          value: ref.watch(integrationsProvider),
          onRetry: () => ref.invalidate(integrationsProvider),
          builder: (integrations) => Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (final integration in integrations) ..._row(integration),
            ],
          ),
        ),
        const Text(
          '連携すると、プライバシー設定の「カレンダー予定の利用に同意」がオンになります。オフにすると、予定は計画に使われません。',
          style: TextStyle(color: AppColors.textMuted, fontSize: 13),
        ),
      ],
    );
  }
}
