import 'package:flutter/foundation.dart';

/// キーの認証の失敗（ブラウザでだけ起きる。ここでは置くだけ）
final googleMapsAuthFailed = ValueNotifier<bool>(false);

/// ブラウザ以外（テスト）では、Google の地図は使えない（呼び出し側が簡易地図にする）。
Future<void> loadGoogleMapsScript(String key) async =>
    throw UnsupportedError('Google Maps はブラウザでだけ使えます');
