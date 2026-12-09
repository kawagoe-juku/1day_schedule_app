/// 外部のページ（カレンダー連携の同意画面）へ、いまのタブで移る。
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import 'open_url_stub.dart' if (dart.library.js_interop) 'open_url_web.dart';

/// URL を開く処理（テストでは差し替えて、渡された URL を確かめる）。
final openUrlProvider = Provider<void Function(String url)>((ref) => openUrl);
