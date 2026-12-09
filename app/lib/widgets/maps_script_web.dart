import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart';
import 'package:web/web.dart' as web;

Future<void>? _loading;

/// キーの認証に失敗した（無効なキー・リファラーの不一致・API が未有効）。Google が、読み込みのあとで知らせてくる
final googleMapsAuthFailed = ValueNotifier<bool>(false);

/// Google Maps JavaScript API を1回だけ読み込み、使えるようになるまで待つ。
///
/// キーを URL に入れるのは Google の仕様（ブラウザ用のキーは公開前提で、リファラーの制限で守る）。
Future<void> loadGoogleMapsScript(String key) => _loading ??= _load(key);

Future<void> _load(String key) {
  final done = Completer<void>();
  const callback = '__onGoogleMapsLoaded';
  // 期限切れのあとで読み込み直すと、前のスクリプトと合わせて2回呼ばれることがある
  globalContext.setProperty(
    callback.toJS,
    (() {
      if (!done.isCompleted) done.complete();
    }).toJS,
  );
  globalContext.setProperty(
    'gm_authFailure'.toJS,
    (() => googleMapsAuthFailed.value = true).toJS,
  );
  final script = web.HTMLScriptElement()
    ..src = Uri.https('maps.googleapis.com', '/maps/api/js', {
      'key': key,
      'loading': 'async',
      'language': 'ja',
      'callback': callback,
    }).toString()
    ..async = true;
  script.addEventListener(
    'error',
    ((web.Event _) {
      // 次に開いたときに、読み込み直せるようにする
      _loading = null;
      if (!done.isCompleted) done.completeError(StateError('地図を読み込めませんでした'));
    }).toJS,
  );
  web.document.head!.append(script);
  // 応答が返らないときも、待ち続けない
  return done.future.timeout(
    const Duration(seconds: 10),
    onTimeout: () {
      _loading = null;
      throw StateError('地図を読み込めませんでした');
    },
  );
}
