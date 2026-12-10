# 同梱フォント（Noto Sans JP のサブセット）

最初の表示で日本語が「□」にならないよう、日本語フォントをアプリに同梱する
（同梱しないと、Flutter Web は表示のたびに不足分のフォントを外部から取りに行く）。

| ファイル                  | 太さ・内容                            | 大きさ    |
| ------------------------- | ------------------------------------- | --------- |
| `NotoSansJP-Regular.ttf`  | 400                                   | 約 2.2 MB |
| `NotoSansJP-SemiBold.ttf` | 600                                   | 約 2.2 MB |
| `OFL.txt`                 | ライセンス（SIL Open Font License 1.1） | 4 KB      |

- 元のフォント：Google Fonts の Noto Sans JP（v57）の `static/NotoSansJP-Regular.ttf`・`static/NotoSansJP-SemiBold.ttf`
  （fonts.google.com の「Download family」の配布物。各 約 5.7 MB）。
- 収録した文字（7,210 字）：ASCII・Latin-1、JIS X 0208 の全文字（記号・全角英数・ひらがな・カタカナ・
  第1水準漢字 2,965 字・第2水準漢字 3,390 字 など）、Windows の機種依存文字のうち 13 区（①〜⑳・㈱ など）、
  半角カタカナ。一覧の作り方は `app/tool/font_codepoints.py`。
  JIS X 0208 の「≒」（U+2252）だけは、元のフォントに無いので入っていない。
- 配信では、CloudFront が圧縮して届ける（各 約 1.3 MB）。そのために、S3 へ置くときに種類 `font/ttf` を付けている（`infra/lib/web-stack.ts` の `DeployWebFonts`）。
- 収録していない文字（第3・第4水準の漢字・絵文字など）は、これまでどおり Flutter が外部から取得して表示する。
- サブセット化で、文字の組み替え・詰めの情報（GSUB・GPOS）は落ちる（横書きの通常の表示には使っていない）。

## 作り直し方

Flutter に付属する `font-subset`（アイコンフォントの削減に使われている道具）で作る。ほかの道具は入れなくてよい。

```sh
# 1. fonts.google.com から Noto Sans JP を取得し、static/ の 2 ファイルを作業用のフォルダに置く
# 2. 収録する文字の一覧を作る
python3 app/tool/font_codepoints.py > codepoints.txt
# 3. サブセットを作る（Regular・SemiBold のそれぞれ）
FONT_SUBSET="$(dirname "$(command -v flutter)")/cache/artifacts/engine/darwin-x64/font-subset"
"$FONT_SUBSET" app/assets/fonts/NotoSansJP-Regular.ttf  <作業用>/NotoSansJP-Regular.ttf  < codepoints.txt
"$FONT_SUBSET" app/assets/fonts/NotoSansJP-SemiBold.ttf <作業用>/NotoSansJP-SemiBold.ttf < codepoints.txt
```

`font-subset` の場所は OS で変わる（Linux は `linux-x64`）。配布物に付いている `OFL.txt` も、あわせて置き換える。
