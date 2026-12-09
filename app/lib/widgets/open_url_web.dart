import 'package:web/web.dart' as web;

/// いまのタブで [url] へ移る（アプリを離れる）。
void openUrl(String url) => web.window.location.assign(url);
