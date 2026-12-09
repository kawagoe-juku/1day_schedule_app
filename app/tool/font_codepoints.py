"""同梱フォント（assets/fonts）に収録する文字を、Flutter の font-subset に渡す形（1行・空白区切り）で出す。

使い方は assets/fonts/README.md を参照。収録範囲:
- ASCII（U+0020〜007E）と Latin-1 の記号・文字（U+00A0〜00FF）
- JIS X 0208 の全文字（1〜8区の記号・全角英数・ひらがな・カタカナ・ギリシャ・キリル・罫線、
  16〜47区の第1水準漢字 2,965 字、48〜84区の第2水準漢字 3,390 字）
- Windows で同じ位置に割り当てられている別の符号（～ － ∥ ￠ ￡ ￢ ― など）と、13区の NEC 特殊文字（①〜⑳・㈱ など）
- 全角英数・記号と半角カタカナ（U+FF01〜FF9F）、よく使う記号（– — ‘ ’ “ ” • … ™ € → など）
"""

import sys

cps = set(range(0x20, 0x7F)) | set(range(0xA0, 0x100)) | set(range(0xFF01, 0xFFA0))
kanji = [0, 0]
for row in [*range(1, 9), *range(16, 85)]:
    for cell in range(1, 95):
        try:
            ch = bytes([0xA0 + row, 0xA0 + cell]).decode("euc_jp")
        except UnicodeDecodeError:
            continue
        cps.update(map(ord, ch))
        if row >= 16:
            kanji[row >= 48] += 1
# Windows（CP932）での割り当て。JIS X 0208 と同じ位置で符号だけ違うものと、13区
for row in [1, 2, 13]:
    for cell in range(1, 95):
        j1, j2 = row + 0x20, cell + 0x20
        s1 = (j1 + 1) // 2 + 0x70
        s2 = j2 + (0x1F if j1 % 2 else 0x7D)
        if j1 % 2 and s2 >= 0x7F:
            s2 += 1
        try:
            cps.update(map(ord, bytes([s1, s2]).decode("cp932")))
        except UnicodeDecodeError:
            pass
cps.update(map(ord, "–—‘’“”•…‰′″※™€←↑→↓−"))
assert kanji == [2965, 3390], kanji
print(len(cps), "文字", file=sys.stderr)
print(" ".join(f"optional:0x{c:X}" for c in sorted(cps)))
