$stageStatus = @{ scan = '配信候補を検索中…'; connect = 'YouTubeの投稿先を確認中…'; download = '元動画を取得中…'; edit = '無言を検出中…'; upload = 'YouTubeに非公開で投稿中…' }
$phaseStatus = @{ video = '映像を取得中…'; audio = '音声を取得中…'; merge = '取得した動画を仕上げ中…'
    h264_nvenc = 'GPU（NVENC）で書き出し中…'; h264_qsv = 'GPU（QSV）で書き出し中…'
    h264_amf = 'GPU（AMF）で書き出し中…'; libx264 = 'CPU（x264）で書き出し中…' }

function Format-ProgressCaption([string]$stage, $progress) {
    $caption = if ($phaseStatus.ContainsKey([string]$progress.phase)) { $phaseStatus[$progress.phase] } else { $stageStatus[$stage] }
    if ($null -ne $progress.percent) { "$caption　$($progress.percent)%" } else { $caption }
}
