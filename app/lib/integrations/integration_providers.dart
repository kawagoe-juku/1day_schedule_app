import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../api/generated/api.dart';

/// カレンダー連携の状態（Google・Outlook）。取り直すときは `ref.invalidate(integrationsProvider)`。
final integrationsProvider = FutureProvider.autoDispose<List<Integration>>(
  (ref) async =>
      (await ref.watch(apiProvider).calendar.listIntegrations()).items,
);
