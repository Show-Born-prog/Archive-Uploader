# Archive-Uploader

## 主な機能

YouTube や Twitch の配信アーカイブから長い無言を短縮し、自分の YouTube チャンネルに非公開で投稿する Windows アプリです。

- 公開アーカイブを URL で指定するか、チャンネルと条件を設定して定期取得できます。
- 無言は音量または Silero の発話検出で判定します。
- 手元の動画でも試し切りし、編集前後を比較できます。

## インストール手順

1. Windows x64 版の [Archive-Uploader-v1.0.1-windows-x64.zip](https://github.com/Show-Born-prog/Archive-Uploader/releases/download/v1.0.1/Archive-Uploader-v1.0.1-windows-x64.zip) を入手し、書き込み可能なフォルダーに展開します。
2. 展開したフォルダーの `Archive-Uploader.cmd` をダブルクリックします。起動には [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download) が必要です。
3. 「接続」の「動作環境」で未導入のツールがあれば、「不足ツールを一括導入」を押します。一括導入には WinGet とインターネット接続が必要です。

## 簡単な使い方

1. 「無言カット」で「動画を選ぶ…」を押し、音声付きの動画を選びます。
2. 「試し切り」を押します。「試し切り完了」が表示されたら「比較レポート」で編集前後を確認できます。

YouTube・Twitch への接続や定期取得の設定は [詳しい使い方](USAGE.md) を参照してください。
