import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { processingModes } from './video-encoder.mjs';

const html = (value) => String(value).replace(/[&<>"']/g, (character) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);

export function timecode(seconds) {
  const centiseconds = Math.round(seconds * 100);
  const fields = [Math.floor(centiseconds / 360000), Math.floor(centiseconds / 6000) % 60,
    Math.floor(centiseconds / 100) % 60];
  return fields.map((value) => String(value).padStart(2, '0')).join(':') + '.' + String(centiseconds % 100).padStart(2, '0');
}

export function buildReport({ input, hasOutput, originalDuration, outputDuration, cuts, options, unconfirmedSpeech,
  detectMs, encodeMs, encoder }) {
  const source = html(pathToFileURL(input).href);
  const title = html(basename(input));
  const detector = options.detector === 'silero'
    ? `Silero（発話しきい値 ${options.speechThreshold}）` : `音量（${options.noiseDb} dBFS）`;
  const player = (id, label, url) => `<section class="player">
    <h2>${label}</h2><video id="${id}" aria-label="${label}" preload="metadata" controls playsinline src="${url}"></video>
    <p class="playback-error" hidden>ここで再生できない場合は、動画プレーヤーでファイルを開いてください。</p>
    <a href="${url}">動画ファイルを開く</a></section>`;
  const rows = cuts.map(({ start, end, from, to, at, remaining }) => {
    const originalCue = Math.max(0, from - 2);
    const editedCue = Math.max(0, at - 2);
    return `<tr><td>${timecode(from)} ～ ${timecode(to)}</td><td>${timecode(at)}</td>
      <td>${(end - start).toFixed(2)} 秒 → ${remaining.toFixed(2)} 秒</td>
      <td><button type="button" data-original="${originalCue}" data-edited="${editedCue}"
        aria-label="元動画 ${timecode(from)} のカットを比較">比較位置へ</button></td></tr>`;
  }).join('\n');

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>無言カットの比較 | ${title}</title>
<style>
  :root { font-family: system-ui, sans-serif; color: #19252b; background: #f6f8f9; line-height: 1.55; }
  * { box-sizing: border-box; }
  body { margin: 0; }
  main { max-width: 72rem; margin: auto; padding: clamp(1rem, 4vw, 2.5rem); }
  h1, h2, p { margin: 0; }
  h1 { font-size: clamp(1.65rem, 4vw, 2.25rem); letter-spacing: .02em; }
  h2 { font-size: 1.125rem; }
  .filename { margin-top: .25rem; color: #4b5c64; overflow-wrap: anywhere; }
  .summary { margin: 1rem 0 1.5rem; }
  .summary dt { color: #4b5c64; font-size: .875rem; }
  .summary dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums; }
  .summary div { display: inline-block; margin: .25rem 1.75rem .25rem 0; }
  .players { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
  .player { display: grid; align-content: start; gap: .4rem; }
  video { display: block; background: #152126; width: 100%; aspect-ratio: 16/9; max-height: 42vh; }
  a { color: #07576a; width: fit-content; }
  .edits { margin-top: 1.75rem; }
  .edits p { margin-top: .35rem; }
  .table-wrap { overflow: auto; max-height: 20rem; margin-top: .75rem; }
  table { width: 100%; border-collapse: collapse; background: white; white-space: nowrap; font-variant-numeric: tabular-nums; }
  td, th { text-align: left; padding: .55rem .7rem; border-bottom: 1px solid #dae2e5; }
  th { position: sticky; top: 0; background: #e9eff1; font-size: .875rem; }
  button { font: inherit; font-weight: 650; color: #07576a; background: white; border: 1px solid #578491;
    border-radius: .3rem; min-height: 2.25rem; padding: .25rem .7rem; cursor: pointer; }
  button:hover, button[aria-current="true"] { background: #dceff2; }
  :focus-visible { outline: 3px solid #a64300; outline-offset: 2px; }
  footer { margin-top: 1.6rem; padding-top: .75rem; border-top: 1px solid #dae2e5; color: #4b5c64; font-size: .875rem; }
  @media (max-width: 42rem) {
    .players { grid-template-columns: 1fr; }
    td:last-child { position: sticky; right: 0; background: white; }
    th:last-child { right: 0; z-index: 1; }
  }
</style>
</head>
<body><main>
  <h1>無言カットの比較</h1><p class="filename">${title}</p>
  <dl class="summary">
    <div><dt>元動画</dt><dd>${timecode(originalDuration)}</dd></div>
    <div><dt>短縮後</dt><dd>${timecode(outputDuration)}</dd></div>
    <div><dt>短縮時間</dt><dd>${timecode(Math.max(0, originalDuration - outputDuration))}（${cuts.length}箇所）</dd></div>
    <div><dt>無言検出</dt><dd>${timecode(detectMs / 1000)}</dd></div>
    <div><dt>書き出し${encoder ? `（${processingModes[options.processingMode].label}）` : ''}</dt><dd>${encoder ? `${timecode(encodeMs / 1000)}（${html(encoder)}）` : 'なし'}</dd></div>
  </dl>
  <div class="players">${player('original', '元動画', source)}${hasOutput ? player('edited', '短縮後', './trimmed.mp4') : ''}</div>
  <section class="edits" aria-label="カット箇所">${hasOutput ? `<h2>カット箇所</h2>
    <p>「比較位置へ」で両方をカット直前に合わせます。順に再生して聞き比べてください。</p>
    <p id="status" role="status" aria-live="polite" hidden></p>
    <div class="table-wrap" tabindex="0" aria-label="カット箇所の一覧"><table>
      <thead><tr><th scope="col">元動画で除いた範囲</th><th scope="col">短縮後のつなぎ目</th>
      <th scope="col">無言の長さ</th><th scope="col">再生位置</th></tr></thead>
      <tbody>${rows}</tbody></table></div>` : `<p>${unconfirmedSpeech
      ? '発話のある区間を確認できなかったため、元動画を表示しています。必要に応じてしきい値を変えてください。'
      : 'カット対象がないため、元動画を表示しています。'}</p>`}</section>
  <footer>判定 ${detector} ／ ${options.minSilence}秒以上の無言を約${options.keep}秒に短縮</footer>
</main>
<script>
  const original = document.querySelector('#original');
  const edited = document.querySelector('#edited');
  for (const video of document.querySelectorAll('video')) {
    const showError = () => { video.nextElementSibling.hidden = false; };
    video.addEventListener('error', showError);
    if (video.error) showError();
  }
  if (edited) {
    original.addEventListener('play', () => edited.pause());
    edited.addEventListener('play', () => original.pause());
    document.querySelector('tbody').addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      for (const [video, amount] of [[original, button.dataset.original], [edited, button.dataset.edited]]) {
        video.pause();
        video.currentTime = Number(amount);
      }
      document.querySelector('[aria-current="true"]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'true');
      const status = document.querySelector('#status');
      status.hidden = false;
      status.textContent = button.closest('tr').cells[0].textContent + ' のカット直前に移動しました。';
    });
  }
</script>
</body></html>`;
}
