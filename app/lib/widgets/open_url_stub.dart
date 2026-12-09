/// ブラウザ以外（テスト）では、外部のページへは移れない。
void openUrl(String url) => throw UnsupportedError('外部のページはブラウザでだけ開けます');
