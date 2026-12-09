/// Google Maps JavaScript API の読み込み。ブラウザでは `<script>` を足し、それ以外（テスト）では使えない。
library;

export 'maps_script_stub.dart'
    if (dart.library.js_interop) 'maps_script_web.dart';
