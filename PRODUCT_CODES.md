# 商品略号（5文字ローマ字）

メルカリShopsの商品を5文字のローマ字で表す共通略号。Muse / Claude Code / Codex のどれでも同じ略号を使う。
正本は `product-codes.json`。40面ラベル印刷（`mercari-shipping-summary.user.js`）にも同じ表が埋め込まれているので、表を変えたら両方を更新すること。

## 付け方

- 5文字 = 商品略4文字 + サイズ等の区分1文字（S / M / L、サイズなしは X など）
- 例: 贅沢スフレ 抹茶 Mサイズ → `MCSLM`（MaCcha SoufLe M）
- 新商品は表に1行足す。キーワード（kw）をすべて含む商品名に一致し、size 指定がある場合はサイズ表記も一致したときだけ使う。上から順に判定する。

## 一覧

| 略号 | 商品 |
|---|---|
| MCSLM / MCSLL / MCSLS | 贅沢スフレ 抹茶 M / L / S |
| ICSLM / ICSLL / ICSLS | 贅沢スフレ クリーミークリーム いちご M / L / S |
| PLSLL / PLSLM / PLSLS | 贅沢スフレ プレーン L / M / S |
| CHSLX | 贅沢スフレ クリーミークリーム チョコ |
| ISCSL | いちごショートケーキ スライス ムースクリーム |
| ISCKH | いちごショートケーキ ホール |
| CKSHX | クッキークラブ スイート・ハート |
| CKVSX | クッキークラブ バニラ・スワール |
| CKCBX | クッキークラブ クリーミー・ブロッサム |
| KIWSX | 極み 鮨 |
| HTDRX | フルーツマーケット ホットドリアン |
| MKPFX | ふわふわ肉球ミルクパフ |
| CRMWN | クリームわん |
| PMAIS / PMAIM / PMAIL | プレミアム抹茶アイス S / M / L |
| TNGIS | 特濃牛乳アイス S |
| TSSTX | トーストスティック 集合！ |
| MKYMX | もこもこ山の野菜＆フルーツパーティー |
| MRNBX | メロイアのんびりシリーズ |
| MNLDX | ミニランド |
| TSORY | 追加送料分 |
| FLTBX | フェイラー トートバッグ |
