# 配信動画の無言カット検証

Windows上の動画を1本指定すると、長い無言を短縮し、元動画と編集結果を比較できます。初期設定では、3秒以上の無言の両端に約0.5秒ずつ残します。

## 動画を1本試す

1. エクスプローラーで動画を [try-silence-cut.cmd](try-silence-cut.cmd) にドラッグ＆ドロップします。
2. `silence-cut-output` の実行フォルダーにある `compare.html` を開きます。短縮後の動画は同じフォルダーの `trimmed.mp4` です。
3. 「比較位置へ」で2つのプレーヤーをカットの直前に合わせ、順に再生します。元動画で除いた時刻、短縮後のつなぎ目、前後の長さを確認できます。

元ファイルはそのままです。カット対象がない場合、比較レポートに元動画が表示されます。ブラウザーで再生できない形式は、レポートの時刻を見ながら普段の動画プレーヤーで確認できます。

## PowerShellから調整する

このフォルダーで実行します。Node.js 20.19 と FFmpeg・ffprobe 2026-06-30 ビルドで確認済みです。各コマンドに PATH が通っている必要があります。

```powershell
node .\silence-cut.mjs 'D:\Videos\配信.mp4'
node .\silence-cut.mjs --min-silence 4 --keep 1.4 --noise-db=-50 'D:\Videos\配信.mp4'
```

`--min-silence` と `--keep` の単位は秒です。音量判定の初期値は `--noise-db=-45` です。小声を広めに残すには、しきい値を下げます。

### BGMが流れ続ける素材

Sileroの発話検出を使えます。セットアップはこのPCで済んでいます。別の環境では、初回のみ次を実行します。取得するのは実行ライブラリとモデルです。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\setup-silero.ps1
```

```powershell
node .\silence-cut.mjs --detector silero 'D:\Videos\配信.mp4'
```

Sileroは元音声と低域を抑えた音声の両方で発話を判定します。`--speech-threshold` の初期値は `0.35` です。発話として拾う範囲を広げたいときは値を下げます。BGMの音量、歌声、ささやき声によって結果が変わるので、最初は比較レポートで切れ目を確認してください。 [Silero VAD](https://github.com/snakers4/silero-vad/tree/v6.2.1)

動画と検出処理はPC内に留まります。書き出しは最初の映像トラック（カバー画像を除く）と最初の音声トラックをMP4（H.264/AAC）に変換します。

## このPCの模擬素材

`fixtures` に合成音声で作った `会話テスト & #01.mp4`、`会話テスト BGMあり.mp4`、`短い間だけ.mp4`、`全編無音.mp4` があります。動画、生成したレポート、モデルはGitの対象外です。
