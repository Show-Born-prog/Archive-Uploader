import { createRunner } from './runner.js';
import { rankEncoders } from './encoder-ranking.mjs';

const root = document.querySelector('#archive-kawaii-v2');
const get = selector => root.querySelector(selector);
const action = name => get(`[data-action="${name}"]`);
const forms = Object.fromEntries([...root.querySelectorAll('[data-form]')].map(form => [form.dataset.form, form]));
const sourceFields = ['platform', 'channel', 'keywords', 'categories', 'days', 'time'];
const editFields = ['detector', 'noiseDb', 'minSilence', 'keep', 'speechThreshold', 'encoder', 'processingMode'];
const encoderLabels = { h264_nvenc: 'GPU書き出し（NVENC）', h264_amf: 'GPU書き出し（AMF）',
  h264_qsv: 'GPU書き出し（QSV）', libx264: 'CPU書き出し（x264）' };
const sourcePicker = get('[data-source-picker]');
const sourceChoices = get('#au2-source-choices');
const sourcePickerLabel = get('[data-source-label]');
const youtubeChannelHelp = get('[data-youtube-channel-help]');
const youtubeChannelHint = get('#au2-youtube-channel-hint');
const sourceDrafts = new Map();
const url = get('#au2-url');
const detector = get('[data-detector]');
const postButton = get('[data-job="post"]');
const trialButton = get('[data-job="trial"]');
const footer = get('.au2-footer-status');
const table = get('.au2-table');
const runner = createRunner(root);
const bridge = window.chrome.webview;

const work = {
  trial: ['cut', '無言を検出中…'],
  'post-archive-url': ['cut', 'アーカイブを確認中…'],
  check: ['auto', '配信候補を検索中…'],
  'install-node': ['environment', 'Node.jsを導入中…'],
  'install-tools': ['environment', '不足ツールを導入中…'],
  environment: ['environment', '動作環境を確認中…']
};
const waiting = {
  'set-trial-directory': '試し切りの保存先を変更中…',
  'save-source': '取得設定を保存中…', 'delete-source': '取得設定を削除中…', 'save-edit': '無言カット設定を保存中…',
  'save-twitch': 'Twitch APIを確認中…', 'set-auto': '定期実行を設定中…',
  'approve-preview': '確認した範囲を保存中…', 'connect-youtube': 'ブラウザーでGoogleの承認を完了してください。',
  'confirm-youtube': '投稿先を保存中…', 'disconnect-youtube': '接続を解除中…'
};
const jobLabels = {
  queued: '処理待ち', connect: '接続確認中', download: '取得中', edit: '編集中', upload: '投稿中',
  posted: '投稿済み', failed: '再確認が必要'
};
const candidateLabels = { category: 'カテゴリー一致', title: 'タイトル一致', all: '取得候補' };
const toolNames = { node: 'Node.js', ffmpeg: 'FFmpeg・ffprobe', ytDlp: 'yt-dlp', silero: 'Silero' };
let progressLabels = { stages: {}, phases: {} };
let snapshot;
let environment;
let bootstrap = false;
let operation;
let awaiting = false;
let serial = 0;
let selectedFile;
let trialNew = false;
let selectedId;
let sourceId;
let pickerRevision;
let schedulePreviewSourceId;
let rowsSignature;
let activeWork;
let notice = { text: '設定を読み込み中…' };
const errors = {};

function text(element, value = '', failed = false) {
  if (element.textContent !== value) element.textContent = value;
  element.toggleAttribute('data-failed', Boolean(failed));
}

function tell(value = '', failed = false) {
  notice = { text: value, failed };
  footer.title = value;
  text(footer, value, failed);
}

function send(name, payload) {
  bridge.postMessage({ action: name, payload });
}

function start(name, payload) {
  if (operation || awaiting || snapshot?.busy) return;
  awaiting = true;
  delete errors[name];
  send(name, payload);
  render();
}

function draft(form, names) {
  return Object.fromEntries(names.map(name => {
    const field = form.elements.namedItem(name);
    return [name, field.type === 'number' ? field.valueAsNumber : field.value];
  }));
}

function differs(form, names, saved) {
  if (!saved) return false;
  const values = draft(form, names);
  if (form === forms.auto) {
    values.channel = values.channel.trim();
    if (values.platform === 'twitch' || values.channel.startsWith('@')) values.channel = values.channel.toLowerCase();
    if (values.platform === 'youtube') values.categories = '';
  }
  return names.some(name => values[name] !== saved[name]);
}

function fill(form, names, values) {
  names.forEach(name => { form.elements.namedItem(name).value = values[name] ?? ''; });
}

function currentSource() {
  return snapshot?.settings.sources.find(source => source.id === sourceId);
}

function currentSourceState() {
  return snapshot?.state.sourceStates?.[sourceId];
}

function sourceLabel(source) {
  if (!source?.channel) return '未設定';
  const filters = [source.keywords, source.categories].filter(Boolean).join('・');
  const channel = source.platform === 'youtube' ? `YouTube　${source.channel}` : source.channel;
  return filters ? `${channel} ／ ${filters}` : channel;
}

function rememberSourceDraft() {
  if (!sourceId || !snapshot) return;
  if (sourceId === 'new' || differs(forms.auto, sourceFields, currentSource())) {
    sourceDrafts.set(sourceId, Object.fromEntries(sourceFields.map(name => [name, forms.auto.elements.namedItem(name).value])));
  } else {
    sourceDrafts.delete(sourceId);
  }
}

function showSource(id) {
  if (id === sourceId) return;
  rememberSourceDraft();
  sourceId = id;
  schedulePreviewSourceId = undefined;
  fill(forms.auto, sourceFields, sourceDrafts.get(id) ?? currentSource() ?? snapshot.newSource);
  selectedId = undefined;
  get('.au2-candidate-list').scrollTop = 0;
  for (const name of ['save-source', 'delete-source', 'check', 'approve-preview', 'set-auto']) delete errors[name];
  render();
}

function renderSourcePicker(busy) {
  const counts = new Map();
  const choices = (snapshot?.settings.sources ?? []).map(source => {
    const label = sourceLabel(source);
    const count = (counts.get(label) ?? 0) + 1;
    counts.set(label, count);
    return [source.id, count > 1 ? `${label}（${count}）` : label];
  });
  if (sourceId === 'new' || sourceDrafts.has('new')) choices.push(['new', '新しい取得設定']);
  const revision = JSON.stringify(choices);
  if (revision !== pickerRevision) {
    const focused = document.activeElement?.dataset.sourceChoice;
    const menuWasOpen = !sourceChoices.hidden;
    sourceChoices.replaceChildren(...choices.map(([id, label]) => {
      const option = document.createElement('button');
      option.type = 'button';
      option.tabIndex = -1;
      option.role = 'option';
      option.dataset.sourceChoice = id;
      option.title = option.textContent = label;
      return option;
    }));
    if (menuWasOpen) {
      if (sourceChoices.hidden) showSourceChoices(true);
      ([...sourceChoices.children].find(option => option.dataset.sourceChoice === focused) ?? sourceChoices.firstElementChild)?.focus();
    }
    pickerRevision = revision;
  }
  for (const option of sourceChoices.children) option.setAttribute('aria-selected', String(option.dataset.sourceChoice === sourceId));
  const label = choices.find(([id]) => id === sourceId)?.[1] ?? '';
  text(sourcePickerLabel, label);
  sourcePicker.title = label;
  sourcePicker.setAttribute('aria-label', label ? `取得設定を選ぶ（${label}）` : '取得設定を選ぶ');
  sourcePicker.disabled = !snapshot || !choices.length;
  action('add-source').disabled = busy || sourceId === 'new';
  action('delete-source').disabled = busy || !sourceId;
  text(action('delete-source'), sourceId === 'new' ? '取り消す' : '削除');
}

function showSourceChoices(open, refocus = false) {
  sourceChoices.hidden = !open;
  sourcePicker.setAttribute('aria-expanded', String(open));
  if (open) (sourceChoices.querySelector('[aria-selected="true"]') ?? sourceChoices.firstElementChild)?.focus();
  else if (refocus) sourcePicker.focus();
}

function renderSourceFields() {
  const fields = forms.auto.elements;
  const youtube = fields.platform.value === 'youtube';
  fields.channel.required = sourceId === 'new' || youtube;
  fields.channel.maxLength = youtube ? 256 : 25;
  fields.channel.placeholder = youtube ? 'チャンネルURL・@ハンドル・ID' : '';
  youtubeChannelHelp.hidden = !youtube;
  youtubeChannelHint.hidden = !youtube;
  get('[data-source-category]').hidden = youtube;
  if (youtube) fields.categories.disabled = true;
  text(get('[data-source-channel]'), youtube ? 'YouTubeチャンネル' : 'Twitchチャンネル名');
  text(get('[data-source-help]'), youtube ? '空欄ならすべての公開ライブを対象にします。複数は「、」で区切ります。'
    : 'タイトルかカテゴリーのどちらかに一致。複数は「、」で区切ります。');
}

function showTab(name) {
  root.querySelectorAll('[data-tab]').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.tab === name)));
  root.querySelectorAll('[data-panel]').forEach(panel => { panel.hidden = panel.dataset.panel !== name; });
  get('.au2-content').scrollTop = 0;
  renderProgress();
}

function localDate(iso, showYear = false) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(+date)) return '';
  const pad = number => String(number).padStart(2, '0');
  return `${showYear ? `${date.getFullYear()}/` : ''}${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function duration(seconds) {
  const centis = Math.round(seconds * 100);
  const stamp = [Math.floor(centis / 360000), Math.floor(centis / 6000) % 60, Math.floor(centis / 100) % 60];
  return `${stamp.map(part => String(part).padStart(2, '0')).join(':')}.${String(centis % 100).padStart(2, '0')}`;
}

function editDetail(edit) {
  if (!edit) return '';
  const note = edit.unconfirmedSpeech ? '（発話が検出されなかったため短縮なし）' : '';
  return `${duration(edit.originalDuration)} → ${duration(edit.outputDuration)}　${edit.cuts}箇所${note}`;
}

function elapsedTime(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${Math.round(ms / 100) / 10}秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
  return duration(seconds).split('.')[0];
}

function resultText(element, caption, failed, { edit, downloadMs, uploadMs } = {}) {
  const times = [];
  function add(label, ms) {
    if (Number.isFinite(ms)) times.push(`${label} ${elapsedTime(ms)}`);
  }
  add('取得', downloadMs);
  add('無言検出', edit?.detectMs);
  if (edit?.encoder === null) times.push('書き出しなし');
  else if (edit?.encoder) add(encoderLabels[edit.encoder] ?? '書き出し', edit.encodeMs);
  add('投稿', uploadMs);
  element.toggleAttribute('data-failed', Boolean(failed));
  if (element.textContent === caption + times.join('')) return;
  element.replaceChildren(caption);
  if (times.length) {
    const line = document.createElement('span');
    line.className = 'au2-times';
    for (const value of times) {
      const part = document.createElement('span');
      part.textContent = value;
      line.append(part);
    }
    element.append(line);
  }
}

function currentPost() {
  const job = snapshot?.state.urlJob;
  return job?.source?.url === url.value.trim() || operation?.action === 'post-archive-url' ? job : undefined;
}

function currentRows() {
  return currentSourceState()?.preview?.videos ?? snapshot?.state.jobs ?? [];
}

function currentRow() {
  return currentRows().find(row => row.id === selectedId);
}

function renderRows() {
  const preview = currentSourceState()?.preview;
  const rows = currentRows();
  const revision = JSON.stringify([Boolean(preview), rows]);
  if (revision !== rowsSignature) {
    const focusedId = document.activeElement?.dataset.row;
    if (!rows.some(row => row.id === selectedId)) selectedId = preview ? undefined : rows[0]?.id;
    const elements = rows.map(row => {
      const element = document.createElement('tr');
      element.dataset.row = row.id;
      const label = preview ? candidateLabels[row.matchedBy] ?? '取得候補'
        : row.processingFailed ? 'YouTubeで処理失敗' : jobLabels[row.status] ?? row.status;
      const fields = [row.title, localDate(row.createdAt), label];
      element.append(...fields.map(value => {
        const cell = document.createElement('td');
        cell.textContent = value ?? '';
        return cell;
      }));
      return element;
    });
    table.tBodies[0].replaceChildren(...elements);
    rowsSignature = revision;
    if (focusedId) elements.find(element => element.dataset.row === focusedId)?.focus({ preventScroll: true });
  }
  [...table.tBodies[0].rows].forEach((row, index) => {
    const selected = row.dataset.row === selectedId;
    row.setAttribute('aria-selected', String(selected));
    row.tabIndex = selected || (!selectedId && index === 0) ? 0 : -1;
  });
  const row = currentRow();
  const channel = snapshot?.settings.sources.length > 1 ? row?.channel : '';
  const detail = preview ? (row?.categories?.length ? `Twitchカテゴリー　${row.categories.join('、')}` : '')
    : [channel, row?.error || row?.cleanupError, editDetail(row?.edit)].filter(Boolean).join('　');
  resultText(get('[data-row-status]'), detail, row?.error || row?.cleanupError, preview ? undefined : row);
  action('open-vod').disabled = !row;
  const youtube = row ? row.source?.platform === 'youtube' : currentSource()?.platform === 'youtube';
  text(action('open-vod'), youtube ? '元の配信を開く' : 'Twitchで開く');
  action('open-video').disabled = !row?.videoId;
  action('open-comparison').disabled = !row?.edit?.report;
  text(action('open-comparison'), row?.mediaRemovedAt ? 'カット記録を開く' : '比較を開く');
}

function renderEnvironment(busy) {
  const silero = detector.value === 'silero' || snapshot?.settings.edit.detector === 'silero';
  const missing = [];
  for (const tool of Object.keys(toolNames)) {
    const checks = environment?.tools ?? [];
    let item;
    if (tool === 'silero' && !environment?.silero && !silero) item = { label: '未使用' };
    else if (bootstrap && tool === 'node') item = { ready: false };
    else if (environment) {
      if (tool === 'node') item = { ready: Boolean(environment.node), version: environment.node };
      if (tool === 'silero') item = { ready: environment.silero };
      if (tool === 'ytDlp') item = checks.find(check => check.name === 'yt-dlp');
      if (tool === 'ffmpeg') {
        const pair = checks.filter(check => ['FFmpeg', 'ffprobe'].includes(check.name));
        item = { ready: pair.length === 2 && pair.every(check => check.ready), version: pair.map(check => check.version).filter(Boolean).join('\n') };
      }
    }
    const entry = get(`[data-tool="${tool}"]`);
    if (item?.ready === false) missing.push(tool);
    text(entry, item?.label ?? (item?.ready === undefined ? '—' : item.ready ? '導入済み' : '未導入'));
    entry.title = item?.version ?? '';
  }
  const installing = operation?.action.startsWith('install-');
  const checked = Boolean(environment || bootstrap);
  const toolsStatus = get('[data-tools]');
  const caption = installing ? operation.caption : missing.length ? `不足 ${missing.length} 件 · ${missing.map(tool => toolNames[tool]).join('、')}`
    : checked ? '必要なツールは導入済み' : '確認中…';
  const error = errors['install-tools'] || errors['install-node'] || errors.environment;
  text(toolsStatus, error && !installing ? `${caption}　${error}` : caption, error && !installing);
  action('install').disabled = (busy && !bootstrap) || Boolean(operation || awaiting) || !missing.length;
  action('install').toggleAttribute('data-needs-action', !action('install').disabled);
  action('check-environment').disabled = busy;
  get('[data-detector-help]').hidden = detector.value !== 'silero' || environment?.silero === true || !checked;
  get('[data-threshold-note]').hidden = !get('[data-detector-help]').hidden;
}

function progressDetail(stage, progress, fallback) {
  const caption = progressLabels.phases[progress?.phase] ?? (stage === 'scan' ? '配信候補を検索中…' : progressLabels.stages[stage]) ?? fallback;
  return { caption, percent: progress?.percent };
}

function activeProgress() {
  const { run, activeProgress: progress, trialRun } = snapshot?.state ?? {};
  const post = currentPost();
  const type = operation?.action;
  if (type && !operation.quiet && work[type]) {
    const [host, fallback] = work[type];
    let detail = { caption: operation.caption ?? fallback };
    if (type === 'check' && run?.sourceId === operation.sourceId && run.startedAt !== operation.runAt && !run.finishedAt) {
      detail = progressDetail(run.stage, progress, fallback);
    }
    if (type === 'trial') detail = progressDetail('edit', trialRun?.progress, fallback);
    if (type === 'post-archive-url' && Object.hasOwn(progressLabels.stages, post?.status)) detail = progressDetail(post.status, post.progress, fallback);
    return { id: operation.id, host, ...detail };
  }
  if (snapshot?.busy && !operation) {
    if (run && !run.finishedAt && Object.hasOwn(progressLabels.stages, run.stage)) {
      const detail = progressDetail(run.stage, progress, work.check[1]);
      const source = snapshot.settings.sources.find(item => item.id === run.sourceId);
      const caption = source && source.id !== sourceId ? `${sourceLabel(source)}　${detail.caption}` : detail.caption;
      return { id: `${run.sourceId}/${run.startedAt}`, host: 'auto', ...detail, caption };
    }
    if (trialRun) return { id: 'external-trial', host: 'cut', ...progressDetail('edit', trialRun.progress, work.trial[1]) };
    if (Object.hasOwn(progressLabels.stages, post?.status)) {
      return { id: post.id, host: 'cut', ...progressDetail(post.status, post.progress, work['post-archive-url'][1]) };
    }
  }
  return undefined;
}

function renderProgress() {
  const progress = activeProgress();
  if (progress) {
    runner.update(progress);
    activeWork = progress;
    const panel = get(`[data-panel="${progress.host === 'environment' ? 'connection' : progress.host}"]`);
    const caption = panel.hidden && Number.isFinite(progress.percent) ? `${progress.caption}　${progress.percent}%` : progress.caption;
    text(footer, caption);
    footer.title = caption;
  } else {
    if (activeWork) {
      const state = snapshot?.state;
      const success = activeWork.host === 'auto' ? successfulCheck(state?.run) : activeWork.id === 'external-trial' ? Boolean(state?.trial)
        : Boolean(state?.urlJob?.videoId && !state.urlJob.cleanupError);
      runner.finish(success);
      activeWork = undefined;
    }
    text(footer, notice.text, notice.failed);
    footer.title = notice.text;
  }
  return progress;
}

function successfulCheck(run) {
  return Boolean(run?.finishedAt && !run.error && !run.failed && !run.unverifiedCategories);
}

function renderAuto(dirty, busy, progress) {
  const { youtube, twitch } = snapshot ?? {};
  const settings = currentSource();
  const { run, preview } = currentSourceState() ?? {};
  const fromYouTube = settings?.platform === 'youtube';
  const connected = fromYouTube ? youtube : twitch;
  const schedule = action('schedule');
  text(schedule, settings?.auto ? 'オン' : 'オフ');
  schedule.setAttribute('aria-pressed', String(Boolean(settings?.auto)));
  schedule.setAttribute('aria-label', settings?.auto ? '定期実行をオフにする' : '定期実行をオンにする');
  schedule.disabled = busy || !(settings?.auto || (!dirty && settings?.channel && youtube && (settings.scope || connected)));
  action('check').disabled = busy || dirty || !settings?.channel || !connected;
  action('approve').disabled = busy || dirty || !preview || !youtube;
  const status = get('[data-auto-status]');
  const error = errors.check || errors['approve-preview'] || errors['save-source'] || errors['set-auto'] || errors['delete-source'];
  const prefix = run?.mode === 'scheduled' ? '定期実行　' : '';
  const unverified = count => count ? `　カテゴリー未確認 ${count}件` : '';
  let summary = '';
  const running = progress?.host === 'auto' && (operation?.sourceId ?? snapshot?.state.run?.sourceId) === sourceId;
  if (running) summary = run?.title ?? '';
  else if (error) summary = error;
  else if (preview) {
    const next = youtube ? '候補と開始日時を確認して、取得範囲を確定してください。' : '「接続」でYouTubeの投稿先を確定してください。';
    summary = `${localDate(preview.cutoff, true)} 以降の配信　${preview.videos.length}件${unverified(preview.unverifiedCategories)}　${next}`;
  } else if (run?.error) summary = `${localDate(run.startedAt)}　${prefix}${run.error}`;
  else if (run?.finishedAt && run.failed) summary = `${localDate(run.finishedAt)}　${prefix}新規投稿 ${run.posted}件、再確認が必要 ${run.failed}件${unverified(run.unverifiedCategories)}`;
  else if (run?.finishedAt && run.stage === 'done') summary = `${localDate(run.finishedAt)}　${prefix}確認完了　新規投稿 ${run.posted}件${unverified(run.unverifiedCategories)}`;
  else if (settings?.channel && !connected) summary = fromYouTube ? '「接続」タブでYouTubeに接続してください。' : '「接続」タブでTwitch APIを設定してください。';
  else if (settings?.channel && !youtube) summary = '定期実行には「接続」でYouTubeの投稿先を確定してください。';
  else if (settings?.scope?.cutoff) summary = `取得開始　${localDate(settings.scope.cutoff, true)}`;
  text(status, summary, !running && (error || run?.error || run?.failed));
  renderRows();
}

function renderDevice() {
  const field = forms.cut.elements.encoder;
  const available = environment?.encoders ?? [];
  for (const option of field.options) {
    if (!option.value.startsWith('h264_')) continue;
    const supported = available.some(item => item.codec === option.value);
    option.hidden = !supported && !option.selected;
    option.disabled = !supported;
  }
  const selected = field.value;
  const gpu = available.find(item => item.codec === selected);
  const cpu = environment?.cpu ?? 'CPU';
  let device = gpu?.device ?? cpu;
  if (bootstrap || errors.environment) device = '動作環境を確認してください';
  else if (!environment || operation?.action === 'environment') device = 'CPU・GPU の性能を確認中…';
  else if (!environment.tools.some(tool => tool.name === 'FFmpeg' && tool.ready)) device = 'FFmpeg 未導入';
  else if (selected === 'auto') {
    const mode = forms.cut.elements.processingMode.value;
    const best = rate => {
      const [first] = rankEncoders(available, mode, rate);
      return !first || first.codec === 'libx264' ? cpu : first.device;
    };
    const local = best(0);
    const post = best(snapshot?.state.uploadRate);
    device = local === post ? local : `試し切り　${local}\n投稿　　　${post}`;
  } else if (selected !== 'cpu' && !gpu) device = `指定した GPU を使用できないため CPU（${cpu}）`;
  text(get('[data-device]'), device);
}

function renderCut(busy) {
  renderDevice();
  const silero = detector.value === 'silero';
  get('[data-threshold="volume"]').hidden = silero;
  get('[data-threshold="silero"]').hidden = !silero;
  forms.cut.elements.noiseDb.disabled = silero || operation?.action === 'save-edit';
  forms.cut.elements.speechThreshold.disabled = !silero || operation?.action === 'save-edit';
  text(get('[data-threshold-note]'), silero ? '発話を広めに拾うには値を下げます。' : '小さな声が切れるときは値を下げます。');
  const fileName = get('[data-file-name]');
  text(fileName, selectedFile?.name);
  fileName.title = selectedFile?.path ?? '';
  action('choose-file').disabled = busy;
  trialButton.disabled = busy || !selectedFile;
  trialButton.toggleAttribute('data-needs-action', Boolean(selectedFile && trialNew));
  const outputDirectory = snapshot?.trialDirectory ?? '';
  const changeDirectory = action('change-trial-directory');
  const openDirectory = action('open-trial-directory');
  changeDirectory.disabled = busy;
  openDirectory.disabled = !outputDirectory;
  changeDirectory.title = openDirectory.title = outputDirectory;
  const trial = snapshot?.state.trial;
  const cutting = operation?.action === 'trial' || activeWork?.id === 'external-trial';
  action('trial-report').disabled = !trial?.report || cutting;
  const trialError = errors.trial || errors['save-edit'] || errors['set-trial-directory'];
  const trialCaption = cutting ? '' : trial ? `${localDate(trial.updatedAt)}　試し切り完了　${editDetail(trial)}` : '';
  resultText(get('[data-trial-status]'), trialError || trialCaption, trialError, { edit: cutting || trialError ? null : trial });

  const destination = snapshot?.youtube?.channel.title;
  const destinationText = `投稿先　${destination ? `${destination}-非公開` : '未接続'}`;
  const dest = get('[data-post-destination]');
  text(dest, destinationText);
  dest.title = destinationText;
  const post = currentPost();
  const posting = operation?.action === 'post-archive-url';
  url.readOnly = posting;
  postButton.disabled = busy || !destination || !url.value.trim() || Boolean(post?.videoId);
  postButton.toggleAttribute('data-needs-action', !postButton.disabled && url.validity.valid && /^https?:\/\//i.test(url.value.trim()));
  text(postButton, post?.status === 'failed' ? '処理を再開' : '短縮して投稿');
  action('post-video').disabled = !post?.videoId || posting;
  action('post-report').disabled = !post?.edit?.report || posting;
  text(action('post-report'), post?.mediaRemovedAt ? 'カット記録を開く' : '比較レポート');
  const postError = errors['post-archive-url'] || (!posting && (post?.error || post?.cleanupError));
  const posted = !posting && post?.videoId ? `非公開で投稿済み　${post.title}` : '';
  resultText(get('[data-post-status]'), postError || posted, postError, posting || errors['post-archive-url'] ? undefined : post);
}

function renderConnection(busy) {
  const twitch = snapshot?.twitch;
  const youtube = snapshot?.youtube;
  const pending = snapshot?.pending;
  const oauth = operation?.action === 'connect-youtube';
  const twitchButton = forms.twitch.querySelector('button[type="submit"]');
  twitchButton.disabled = busy;
  twitchButton.toggleAttribute('data-needs-action', !twitch);
  text(get('[data-connection="twitch"]'), twitch ? '接続済み' : '未接続');
  const connection = oauth ? (operation.cancelling ? '取り消し中…' : '承認待ち') : pending ? `投稿先の確定待ち　${pending.title}`
    : youtube ? `接続済み　${youtube.channel.title}` : '未接続';
  text(get('[data-connection="youtube"]'), connection);
  action('oauth').disabled = busy;
  action('oauth').toggleAttribute('data-needs-action', !youtube && !pending && !oauth);
  action('reconnect').disabled = busy || !youtube;
  action('disconnect').disabled = busy || !youtube;
  action('destination').disabled = busy || !(youtube || pending);
  action('cancel-oauth').disabled = !oauth || operation.cancelling;
  renderEnvironment(busy);
}

function render() {
  const settings = snapshot?.settings;
  const busy = !settings || bootstrap || Boolean(operation || awaiting || snapshot?.busy);
  const progress = renderProgress();
  const sourceDirty = sourceId === 'new' || differs(forms.auto, sourceFields, currentSource());
  for (const [form, names, dirty, saving] of [
    [forms.auto, sourceFields, sourceDirty, 'save-source'],
    [forms.cut, editFields, differs(forms.cut, editFields, settings?.edit), 'save-edit']
  ]) {
    names.forEach(name => { form.elements.namedItem(name).disabled = !settings || operation?.action === saving; });
    const button = form.querySelector('button[type="submit"]');
    button.disabled = busy;
    button.toggleAttribute('data-needs-action', dirty);
  }
  renderSourcePicker(busy);
  renderSourceFields();
  renderAuto(sourceDirty, busy, progress);
  renderCut(busy);
  renderConnection(busy);
}

function updateSnapshot(name, data) {
  const displayedSourceId = sourceId;
  const changedSourceId = ['save-source', 'delete-source'].includes(name) ? operation?.sourceId ?? displayedSourceId : undefined;
  const canApplySuggestedSelection = displayedSourceId === changedSourceId;
  if (!canApplySuggestedSelection) rememberSourceDraft();
  if (changedSourceId) sourceDrafts.delete(changedSourceId);
  const stillAvailable = displayedSourceId === 'new' || data.settings.sources.some(source => source.id === displayedSourceId);
  const nextSourceId = (canApplySuggestedSelection ? data.selectedSourceId : undefined)
    ?? (stillAvailable ? displayedSourceId : data.settings.sources[0]?.id ?? 'new');
  if (nextSourceId !== displayedSourceId) selectedId = undefined;
  if (name === 'save-edit' || !differs(forms.cut, editFields, snapshot?.settings.edit)) fill(forms.cut, editFields, data.settings.edit);
  const post = data.state.urlJob;
  if (post && (name === 'post-archive-url' || (!snapshot && !url.value))) url.value = post.source.url;
  if (!snapshot && !operation) tell();
  snapshot = data;
  sourceId = nextSourceId;
  if (nextSourceId !== displayedSourceId || !sourceDrafts.has(sourceId)) {
    fill(forms.auto, sourceFields, sourceDrafts.get(sourceId) ?? currentSource() ?? snapshot.newSource);
  }
}

const dialog = get('dialog');
let dialogAction;
function confirmDialog(title, description, button, callback) {
  if (dialog.open) return;
  text(get('#au2-dialog-title'), title);
  text(get('[data-dialog-text]'), description);
  const confirm = get('[data-dialog-confirm]');
  confirm.hidden = !callback;
  if (callback) text(confirm, button);
  text(get('[data-dialog-cancel]'), callback ? '取り消す' : '閉じる');
  dialogAction = callback;
  dialog.returnValue = 'cancel';
  dialog.showModal();
}

dialog.addEventListener('close', () => {
  if (dialog.returnValue === 'confirm') dialogAction?.();
  dialogAction = undefined;
});

function showDestination() {
  const pending = snapshot?.pending;
  const active = snapshot?.youtube;
  const channel = pending ?? active?.channel;
  if (!channel) return;
  const expiry = !pending && active.expiresAt ? `\n期限 ${localDate(active.expiresAt, true)}` : '';
  const schedules = pending && channel.id !== active?.channel.id && snapshot.settings.sources.some(source => source.auto)
    ? '\n投稿先を変えると、すべての定期実行がオフになります。' : '';
  confirmDialog('YouTubeの投稿先を確認', `${channel.title}-非公開\n${channel.id}${expiry}${schedules}`, '投稿先を確定',
    pending ? () => start('confirm-youtube', { channelId: pending.id }) : undefined);
}

function confirmSourceScope(enableSchedule = false) {
  const settings = currentSource();
  const preview = currentSourceState()?.preview;
  const destination = snapshot?.youtube?.channel.title;
  if (!settings || !preview || !destination) return;
  const source = preview.channelTitle ? `取得元　${preview.channelTitle}\n` : '';
  const schedule = enableSchedule ? `\n毎日 ${settings.time} に定期実行します。` : '';
  confirmDialog('取得範囲を確定', `${source}${localDate(preview.cutoff, true)} 以降の対象配信を、${destination}に非公開で投稿します。\n現在の候補 ${preview.videos.length}件${schedule}`,
    enableSchedule ? '確定してオンにする' : '取得範囲を確定',
    () => start('approve-preview', { sourceId: settings.id, checkedAt: preview.checkedAt, enableSchedule }));
}

function toggleSchedule() {
  const settings = currentSource();
  if (settings.auto || settings.scope) {
    start('set-auto', { sourceId, enabled: !settings.auto });
  } else if (currentSourceState()?.preview) {
    confirmSourceScope(true);
  } else {
    schedulePreviewSourceId = sourceId;
    start('check', { sourceId, previewOnly: true });
  }
}

function complete(result) {
  const type = result.action;
  const state = snapshot?.state;
  const completedSource = operation?.sourceId;
  const schedulePreview = type === 'check' ? schedulePreviewSourceId : undefined;
  if (type === 'check') schedulePreviewSourceId = undefined;
  const installing = type.startsWith('install-');
  const tracked = operation?.action === type || (installing && operation?.action?.startsWith('install-')) || (awaiting && !operation);
  if (tracked) { awaiting = false; operation = undefined; }
  if (tracked && activeWork) {
    const worked = type === 'check' ? successfulCheck(state?.run)
      : type === 'post-archive-url' ? Boolean(state?.urlJob?.videoId && !state.urlJob.cleanupError) : true;
    runner.finish(result.ok && worked);
    activeWork = undefined;
  }
  if (!result.ok) {
    if (!completedSource || completedSource === sourceId) errors[type] = result.error;
    if (!result.quiet || !notice.text) tell(result.error, true);
    return;
  }
  if (type === 'save-twitch') forms.twitch.reset();
  if (type === 'save-source') { delete errors.check; delete errors['set-auto']; delete errors['approve-preview']; }
  if (installing) { delete errors['install-node']; delete errors['install-tools']; delete errors.environment; }
  const scheduledSource = snapshot?.settings.sources.find(source => source.id === completedSource);
  const success = {
    'set-trial-directory': '試し切りの保存先を変更しました。',
    'save-source': '取得設定を保存しました。', 'delete-source': '取得設定を削除しました。', 'save-edit': '無言カット設定を保存しました。',
    'save-twitch': 'Twitch APIに接続しました。', 'confirm-youtube': 'YouTubeの投稿先を保存しました。',
    'disconnect-youtube': 'YouTubeの接続を解除しました。',
    'approve-preview': scheduledSource?.auto ? '取得範囲を確定し、定期実行をオンにしました。' : '取得範囲を確定しました。',
    'set-auto': scheduledSource?.auto ? '定期実行をオンにしました。' : '定期実行をオフにしました。',
    'install-tools': '不足ツールの導入が完了しました。'
  };
  if (result.oauthCancelled) tell('Googleの承認待ちを取り消しました。');
  else if (!result.quiet) tell(success[type]);
  if (type === 'connect-youtube' && !result.oauthCancelled && snapshot?.pending) showDestination();
  if (schedulePreview && schedulePreview === completedSource && schedulePreview === sourceId && !differs(forms.auto, sourceFields, currentSource())) {
    if (currentSource()?.scope) start('set-auto', { sourceId, enabled: true });
    else confirmSourceScope(true);
  }
}

bridge.addEventListener('message', ({ data: message }) => {
  const data = message.data;
  switch (message.type) {
    case 'artwork':
      if (data?.cat) {
        get('.au2-tab-cat source').srcset = data.stillCat;
        const cat = get('.au2-tab-cat img');
        cat.src = data.cat;
        cat.hidden = false;
      }
      if (data?.runner) runner.load(data.runner);
      break;
    case 'progress-labels': progressLabels = data; break;
    case 'snapshot': updateSnapshot(data.action, data.snapshot); break;
    case 'environment': environment = data; break;
    case 'bootstrap':
      bootstrap = true;
      showTab('connection');
      tell('Node.jsが見つかりません。「動作環境」から導入してください。', true);
      break;
    case 'node-ready': bootstrap = false; break;
    case 'file': selectedFile = data; trialNew = true; delete errors.trial; break;
    case 'started':
      awaiting = false;
      delete errors[data.action];
      operation = { ...data, id: ++serial, runAt: snapshot?.state.run?.startedAt, caption: work[data.action]?.[1] };
      if (!data.quiet) tell(waiting[data.action]);
      if (data.action === 'connect-youtube') queueMicrotask(() => action('cancel-oauth').focus());
      break;
    case 'install-verifying': if (operation) operation.caption = '導入したツールを確認中…'; break;
    case 'oauth-cancelling':
      if (operation) operation.cancelling = true;
      tell('Googleの承認待ちを取り消しています…');
      break;
    case 'result': complete(data); break;
    case 'notice': awaiting = false; tell(data.text, data.failed); break;
  }
  render();
});

root.querySelectorAll('[data-tab]').forEach(tab => tab.addEventListener('click', () => {
  if (tab.getAttribute('aria-pressed') !== 'true') showTab(tab.dataset.tab);
}));
sourcePicker.addEventListener('click', () => showSourceChoices(sourceChoices.hidden, true));
sourcePicker.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    showSourceChoices(true);
  }
});
sourceChoices.addEventListener('click', event => {
  const option = event.target.closest('[data-source-choice]');
  if (!option) return;
  showSource(option.dataset.sourceChoice);
  showSourceChoices(false, true);
});
sourceChoices.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    showSourceChoices(false, true);
    return;
  }
  const option = event.target.closest('[data-source-choice]');
  if (option && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    option.click();
  } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const next = { ArrowUp: option?.previousElementSibling, ArrowDown: option?.nextElementSibling,
      Home: sourceChoices.firstElementChild, End: sourceChoices.lastElementChild }[event.key];
    next?.focus();
  }
});
const pickerArea = sourcePicker.parentElement;
pickerArea.addEventListener('focusout', event => {
  if (!sourceChoices.hidden && !pickerArea.contains(event.relatedTarget)) showSourceChoices(false);
});
document.addEventListener('pointerdown', event => {
  if (!sourceChoices.hidden && !pickerArea.contains(event.target)) showSourceChoices(false);
});
const videoHelp = get('[data-video-help]');
const videoHint = get('#au2-video-hint');
let hideHintTimer;
function showVideoHint() {
  clearTimeout(hideHintTimer);
  videoHint.hidden = false;
  const anchor = videoHelp.getBoundingClientRect();
  const height = videoHint.offsetHeight;
  const top = anchor.top >= height + 16 ? anchor.top - height - 4 : anchor.bottom + 4;
  videoHint.style.top = `${Math.max(12, Math.min(top, innerHeight - height - 12))}px`;
  videoHint.style.left = `${Math.max(12, Math.min(anchor.left - 8, innerWidth - videoHint.offsetWidth - 12))}px`;
}
function hideVideoHint() {
  clearTimeout(hideHintTimer);
  videoHint.hidden = true;
}
videoHelp.addEventListener('pointerenter', showVideoHint);
videoHelp.addEventListener('focus', showVideoHint);
videoHelp.addEventListener('click', showVideoHint);
videoHelp.addEventListener('blur', hideVideoHint);
videoHint.addEventListener('pointerenter', () => clearTimeout(hideHintTimer));
for (const element of [videoHelp, videoHint]) {
  element.addEventListener('pointerleave', () => {
    if (!videoHelp.matches(':focus-visible')) hideHintTimer = setTimeout(hideVideoHint, 150);
  });
}
get('.au2-content').addEventListener('scroll', event => {
  if (videoHint.hidden) return;
  const area = event.currentTarget.getBoundingClientRect();
  const anchor = videoHelp.getBoundingClientRect();
  if (videoHelp.matches(':focus-visible') && anchor.top >= area.top && anchor.bottom <= area.bottom) showVideoHint();
  else hideVideoHint();
});
window.addEventListener('resize', hideVideoHint);
const channelHelpField = youtubeChannelHelp.closest('.au2-field');
for (const event of ['pointerenter', 'focus']) {
  youtubeChannelHelp.addEventListener(event, () => channelHelpField.removeAttribute('data-help-dismissed'));
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !videoHint.hidden) {
    hideVideoHint();
    event.preventDefault();
  }
  if (event.key === 'Escape' && getComputedStyle(youtubeChannelHint).visibility === 'visible') {
    channelHelpField.setAttribute('data-help-dismissed', '');
    event.preventDefault();
  }
});
table.addEventListener('click', event => {
  const row = event.target.closest('tr[data-row]');
  if (!row) return;
  selectedId = row.dataset.row;
  renderRows();
  row.focus({ preventScroll: true });
});
table.addEventListener('keydown', event => {
  const row = event.target.closest('tr[data-row]');
  if (!row) return;
  const next = { ArrowDown: row.nextElementSibling, ArrowUp: row.previousElementSibling,
    Home: table.tBodies[0].firstElementChild, End: table.tBodies[0].lastElementChild }[event.key];
  if (!next) return;
  event.preventDefault();
  selectedId = next.dataset.row;
  renderRows();
  next.focus();
});

const handlers = {
  environment: () => { showTab('connection'); get('.au2-environment').scrollIntoView({ block: 'nearest' }); action('install').focus(); },
  'choose-file': () => send('choose-video'),
  'trial-report': () => send('open-result', { source: 'trial', kind: 'report' }),
  'change-trial-directory': () => send('change-trial-directory'),
  'open-trial-directory': () => send('open-trial-directory'),
  'post-report': () => send('open-result', { source: 'post', kind: 'report' }),
  'post-video': () => send('open-result', { source: 'post', kind: 'video' }),
  'open-vod': () => send('open-result', { source: 'auto', kind: 'vod', id: selectedId, sourceId }),
  'open-video': () => send('open-result', { source: 'auto', kind: 'video', id: selectedId, sourceId }),
  'open-comparison': () => send('open-result', { source: 'auto', kind: 'report', id: selectedId, sourceId }),
  'add-source': () => {
    showSource('new');
    forms.auto.elements.channel.focus();
  },
  'delete-source': () => {
    if (sourceId === 'new') {
      const first = snapshot.settings.sources[0];
      if (first) showSource(first.id);
      else fill(forms.auto, sourceFields, snapshot.newSource);
      sourceDrafts.delete('new');
      render();
      return;
    }
    const source = currentSource();
    const schedule = source.auto ? '\nこの設定の定期実行も停止します。' : '';
    confirmDialog('取得設定を削除', `${sourcePickerLabel.textContent}を削除します。${schedule}\n投稿履歴は引き続き表示されます。`,
      '削除', () => start('delete-source', { sourceId: source.id }));
  },
  schedule: toggleSchedule,
  check: () => start('check', { sourceId }),
  approve: () => confirmSourceScope(),
  'twitch-console': () => send('twitch-console'),
  'google-console': () => send('google-console'),
  oauth: () => send('choose-oauth'),
  reconnect: () => start('connect-youtube'),
  destination: showDestination,
  disconnect: () => confirmDialog('YouTube接続を解除', 'このアプリのYouTube接続を解除します。すべての定期実行がオフになります。',
    '接続を解除', () => start('disconnect-youtube')),
  'cancel-oauth': () => send('cancel-oauth'),
  install: () => start('install-tools', { silero: detector.value === 'silero' || snapshot?.settings.edit.detector === 'silero' }),
  'open-folder': () => send('open-folder'),
  'check-environment': () => start('environment')
};
root.querySelectorAll('[data-action]').forEach(button => button.addEventListener('click', handlers[button.dataset.action]));
trialButton.addEventListener('click', () => {
  if (!forms.cut.reportValidity()) return;
  trialNew = false;
  start('trial', { path: selectedFile.path, edit: draft(forms.cut, editFields) });
});

const submits = {
  cut: () => start('save-edit', draft(forms.cut, editFields)),
  auto: () => start('save-source', { ...draft(forms.auto, sourceFields), sourceId }),
  post: () => {
    if (forms.cut.reportValidity()) start('post-archive-url', { url: url.value, edit: draft(forms.cut, editFields), channelId: snapshot.youtube.channel.id });
  },
  twitch: () => start('save-twitch', draft(forms.twitch, ['clientId', 'clientSecret']))
};
for (const [name, form] of Object.entries(forms)) {
  form.addEventListener('submit', event => { event.preventDefault(); submits[name](); });
  form.addEventListener('input', () => {
    if (name === 'post') delete errors['post-archive-url'];
    if (name === 'cut') delete errors['save-edit'];
    if (name === 'auto') delete errors['save-source'];
    render();
  });
}

render();
send('ready');
