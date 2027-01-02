# Archive-Uploader の詳しい使い方

YouTubeやTwitchの配信アーカイブの長い無言を詰めて、自分のYouTubeチャンネルに非公開で投稿するWindowsアプリです。YouTubeとTwitchのチャンネルを指定して定期取得できます。

## 初回設定

1. [Archive-Uploader.cmd](Archive-Uploader.cmd) をダブルクリックします。画面の表示には Microsoft Edge WebView2 Runtime を使います。「接続」の「動作環境」で導入状況を確認し、「不足ツールを一括導入」で必要なツールを導入できます。無言カットで Silero を選択している場合は Silero も対象です。初回は画面の起動に少し時間がかかります。
2. Twitchを取得元にする場合は、「接続」の [Twitch開発者コンソール](https://dev.twitch.tv/console/apps) でアプリを登録し、Client IDとClient Secretを入力して「Twitchに接続」を押します。この接続はTwitchの公開アーカイブの一覧確認に使用します。
3. Google Cloudプロジェクトの [YouTube Data API v3](https://console.cloud.google.com/apis/library/youtube.googleapis.com) を有効にします。OAuthの承認画面を設定し、デスクトップ アプリ用のOAuthクライアントJSONをダウンロードします。外部アプリをテスト中として設定した場合は、ご自身のGoogleアカウントをテストユーザーに追加します。「OAuth JSONを選んで接続…」でJSONを選び、ブラウザーで承認した後、アプリに表示される投稿先を確認します。テスト中の外部アプリでは通常7日で再接続が必要になります。 [Googleのデスクトップ認証](https://developers.google.com/identity/protocols/oauth2/native-app) · [トークンの有効期限](https://developers.google.com/identity/protocols/oauth2#expiration)
4. 「自動取得」で取得元を選び、チャンネル、絞り込み条件、実行時刻を保存します。Twitchはチャンネル名、YouTubeはチャンネルURL、`@ハンドル`、またはチャンネルIDで指定できます。条件を増やすには「取得する配信」の「追加」を押します。「今すぐ確認」は表示中の設定だけに適用します。初回にさかのぼる日数の既定値は1日で、`0` は確認した時刻以降です。設定ごとに開始日時と候補を確認し、「取得範囲を確定」を押します。
5. 「今すぐ確認」で処理を開始するか、表示中の設定の「定期実行」をオンにします。範囲が未確定なら「オフ」から候補を確認し、「確定してオンにする」で有効にできます。時刻とオン・オフは設定ごとに指定でき、時刻はWindowsのローカル時刻です。Windowsにサインイン中ならアプリを閉じても動作し、通知領域のアイコンから進捗を確認できます。開始と完了はWindowsの通知でお知らせします。実行を逃した場合も確認済みの開始日以降の公開VODを再探索します。 [Windowsタスク スケジューラ](https://learn.microsoft.com/en-us/windows/win32/taskschd/tasksettings-startwhenavailable)

## 日常の操作

- 設定の選択欄で編集対象を切り替えられます。以前の取得設定は最初のセットとして引き継がれます。無言カット設定と投稿先は全セット共通です。同じVODが複数の条件に当てはまっても、投稿済みのVODは再投稿しません。設定を削除するとその定期実行が停止し、投稿履歴は引き続き確認できます。
- タイトルとカテゴリーを両方設定した場合は、どちらかに一致すれば候補になります。「Twitchカテゴリー」に `Just Chatting` または `雑談` を入れると、タイトルにその文字がない配信も拾えます。カテゴリーだけで探すときはタイトル欄を空にします。カテゴリーはVODに記録された章情報から判定し、途中でカテゴリーが変わった配信は、一致する章があればVOD全体が対象です。取得条件を変えたら候補を確認し直してください。 [yt-dlpのTwitch章情報の取得方法](https://github.com/yt-dlp/yt-dlp/blob/master/yt_dlp/extractor/twitch.py)
- YouTubeの候補は、配信開始日時が取得範囲内にあり、配信が終了した公開ライブアーカイブです。タイトルのキーワードを空欄にすると、その範囲の公開ライブアーカイブをすべて候補にします。候補の確認には、投稿先を設定したYouTube接続を使います。 [YouTube Data API の配信情報](https://developers.google.com/youtube/data/reference/rest/v3/videos#liveStreamingDetails)
- 「無言カット」で調整し、「動画を選ぶ…」と「試し切り」でローカル動画の結果を確認できます。「比較レポート」の「比較位置へ」で、元動画と編集結果をカットの直前に合わせて再生できます。「無言カット設定を保存」で自動取得にも反映します。既定値は −30 dBFS、3秒以上の無言を約1秒に短縮です。BGM付きの動画はSileroを選べます。
- 試し切りの結果は既定で `%LOCALAPPDATA%\Archive-Uploader\trials` に保存します。「保存先を変更…」で次回以降のフォルダーを指定し、「保存先を開く」で現在の保存先をエクスプローラーに表示できます。
- URLから投稿するには、「接続」でYouTubeの投稿先を確定し、「無言カット」に配信終了済みのYouTubeまたはTwitchのアーカイブURLを貼り付けて「短縮して投稿」を押します。ログインせず視聴できるアーカイブを、その時点の無言カット設定で処理し、非公開で投稿します。途中で止まった処理は同じURLで再開できます。YouTubeから取得する際は、最新版のyt-dlpとNode.js 22以降を使ってください。 [yt-dlpのJavaScript実行環境](https://github.com/yt-dlp/yt-dlp/wiki/EJS)
- YouTubeのダウンロードで HTTP 403 が出る場合は、`winget upgrade --id yt-dlp.yt-dlp --exact` でyt-dlpを更新し、「処理を再開」を押してください。
- 「配信投稿状況」「単品カット」「動作環境」には実行中の工程を表示します。取得・書き出し・投稿の割合が分かる場合は％で、確認中などの割合が分からない工程は動くバーで表示します。投稿済みの動画は「YouTubeで開く」で再生できます。15分を超える動画を投稿するときは、投稿先チャンネルで長尺動画をアップロードできる状態にしてください。
- 自動取得の処理が途中で止まったら「今すぐ確認」を押します。再開時は取得済み・編集済みのファイルを使い、YouTubeの受信位置を照会します。最終送信の結果が不明で投稿も見つからない場合は、照会できるまで確認待ちにします。 [YouTubeの再開可能アップロード](https://developers.google.com/youtube/data/guides/using_resumable_upload_protocol)
- 取得した元動画と編集動画は、YouTube側で処理完了を確認してから削除します。投稿後に処理が続いている場合は、アプリを開いている間や次の定期実行で再確認します。以前の投稿にも適用します。投稿履歴（元動画と投稿先のID、タイトル、投稿日時）とカット記録は `%LOCALAPPDATA%\Archive-Uploader` に残ります。「接続」の「データフォルダーを開く」から確認できます。試し切りの元動画と結果は保存されます。認証情報とアップロード再開URLはWindowsユーザーに紐づくDPAPIで保護します。

## 動画処理と処理時間

「無言カット」の「動画処理」でエンコード方式と処理モードを選べます。初期設定は「自動選択（推奨）」と「バランス」です。見出し横の「？」にマウスを合わせるか、Tab キーでフォーカスすると説明が表示されます。Esc キーで閉じられます。

「自動選択」は、この PC で実際に書き出せる CPU（x264）と GPU（NVIDIA NVENC、Intel Quick Sync Video、AMD AMF）をモードごとに比較します。「使用デバイス」には現在の設定で使う予定の機器を表示します。試し切りと投稿で選択が異なる場合は、それぞれの機器が表示されます。

特定の方式を使いたい場合は、検出された GPU 方式または「CPU のみ（x264）」を選びます。GPU を使えない場合は同じ処理モードで CPU に切り替わります。短縮する箇所がなければ元動画をそのまま使います。

| 処理モード | 用途 |
| --- | --- |
| 高画質 | 元映像に近い画質を優先し、圧縮効率も評価します。処理時間が長くなる場合があります。 |
| バランス | 画質・処理時間・ファイル容量の3つを総合評価します。 |
| 高速 | 所要時間が最も短いと見込まれる方式を選びます。画質が下がる場合があります。 |

投稿時は、容量と所要時間を記録できた直近最大5件の成功した投稿から、転送速度の中央値を求めます。「バランス」「高速」では、書き出し時間に推定アップロード時間を加えて比較します。試し切りと、まだ投稿実績がない場合は書き出し時間だけを時間の比較に使います。測定のための通信は行いません。

初回起動時に同じ無音のテスト映像（1080p60、高画質・バランスは2秒、高速は4秒）を H.264 に変換します。画質は元映像との類似度（SSIM）、圧縮効率は同じ長さの映像の容量から評価します。高画質では画質の劣化と容量を4対1、バランスでは劣化・時間・容量を同じ重みで比較します。

実際の結果は素材や PC の負荷、回線状況によって変わります。特に短い低解像度の動画では、GPU の準備にかかる時間の影響で、自動選択された GPU より CPU のほうが速いことがあります。

測定結果は最長7日間保存し、起動時に短い映像で各方式の動作を再確認します。「接続」→「動作環境」→「再確認」で全モードを測り直せます。アプリを閉じた状態での定期実行では、自動選択で書き出す前に該当モードを測定します。

GPU の目標ビットレートは元映像のビットレート、解像度、フレームレートと処理モードに応じて決まります。試し切りと URL 投稿には画面上の選択が使われます。自動取得には「無言カット設定を保存」で反映します。

- 「単品カット」の結果欄と、「配信投稿状況」で選んだ動画の下に、取得・無言検出・書き出し・投稿の所要時間と、実際に使ったエンコーダーが表示されます。試し切りでは無言検出と書き出しを計測し、比較レポートにも残します。
- 書き出し時間には GPU から CPU への切り替えと出力の確認を含みます。取得と投稿は再開前後の処理時間を累計し、停止中の時間と投稿後の YouTube 側の処理時間は含めません。再利用した編集結果は前回の計測値を表示し、旧版で計測していない項目は省略します。

## PowerShellから調整する

このフォルダーで実行します。Node.js、FFmpeg、ffprobe に PATH が通っている必要があります。

```powershell
node .\silence-cut.mjs 'D:\Videos\配信.mp4'
node .\silence-cut.mjs --mode speed 'D:\Videos\配信.mp4'
node .\silence-cut.mjs --encoder cpu 'D:\Videos\配信.mp4'
node .\silence-cut.mjs --min-silence 4 --keep 1.4 --noise-db=-35 'D:\Videos\配信.mp4'
```

`--encoder` は `auto`（初期値）、`h264_nvenc`、`h264_qsv`、`h264_amf`、`cpu` から選べます。`--mode` は `quality`（高画質）、`balanced`（バランス、初期値）、`speed`（高速）です。

`--min-silence` と `--keep` の単位は秒です。音量判定の初期値は −30 dBFS です。小声を広めに残したい場合は、`--noise-db=-35` のようにしきい値を下げます。

### BGMが流れ続ける素材

Sileroの発話検出を使えます。初回に次を実行すると、実行ライブラリとモデルを取得します。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-silero.ps1
```

```powershell
node .\silence-cut.mjs --detector silero 'D:\Videos\配信.mp4'
```

Sileroは元音声と低域を抑えた音声の両方で発話を判定します。`--speech-threshold` の初期値は `0.35` です。発話として拾う範囲を広げたいときは値を下げます。BGMの音量、歌声、ささやき声によって結果が変わるので、最初は比較レポートで切れ目を確認してください。 [Silero VAD](https://github.com/snakers4/silero-vad/tree/v6.2.1)

動画と検出処理はPC内に留まります。書き出しは最初の映像トラック（カバー画像を除く）と最初の音声トラックをMP4（H.264/AAC）に変換します。

## 同梱素材とライセンス

- タブの猫は Last tick の素材を配色・調整したものです。 [32x32 Pixel kittens Cats](https://last-tick.itch.io/animated-pixel-kittens-cats-32x32)
- 進捗表示のキャラクターとアニメーションは Xiao Su Zao Shui の素材をもとにしています。 [Cute pixel character sprite sheets](https://xiaosuzaoshui.itch.io/cute-pixel-character-sprite-sheets)
- DotGothic16 と Silkscreen は SIL Open Font License 1.1 です。 [DotGothic16](src/ui/fonts/DotGothic16-OFL.txt) · [Silkscreen](src/ui/fonts/Silkscreen-OFL.txt)
- WebView2 SDK 1.0.3537.50 の WinForms 用 DLL とローダーには Microsoft のライセンスと第三者の通知文を同梱しています。 [ライセンス](src/webview2/LICENSE.txt) · [通知文](src/webview2/NOTICE.txt)
