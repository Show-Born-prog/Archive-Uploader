import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { access, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { AppError, defaultSource, editSettings, findSource, hasApprovedScope, makeStore, matchesPreview, messageFor, project, readJson, replaceFile, runTool, saveSourceDraft, windowsPowerShell, withSource } from './app-store.mjs';
import { checkArchives, cutMedia, postArchiveUrl, publicState, runScheduledSources, withProgress } from './archive-run.mjs';
import { cleanupPostedArchives, hasCleanupPending } from './archive-cleanup.mjs';
import { twitchClient } from './twitch.mjs';
import { connectYouTube } from './youtube.mjs';
import { probeEncoders } from './video-encoder.mjs';

const action = process.argv[2];
const store = makeStore(process.env.ARCHIVE_UPLOADER_DATA);
const needYouTube = '「接続」タブでYouTubeに接続し、投稿先チャンネルを確定してください。';
const trialDirectory = (settings) => typeof settings.trialDirectory === 'string' && isAbsolute(settings.trialDirectory)
  ? settings.trialDirectory : join(store.root, 'trials');

async function status(selectedSourceId) {
  const [settings, state, twitch, youtube, pending] = await Promise.all([
    store.settings(), store.state(), store.account('twitch'), store.account('youtube'), store.account('youtube-pending')
  ]);
  const busy = process.env.ARCHIVE_UPLOADER_ACTIVE === '1';
  const validRun = (run) => run && !run.finishedAt && !(busy && run.sourceId === state.run?.sourceId && run.startedAt === state.run?.startedAt)
    ? { ...run, stage: 'failed', error: '前回の実行が途中で終了しました。「今すぐ確認」で再開できます。' } : run;
  const view = publicState(state, busy);
  view.run = validRun(view.run);
  if (!busy) view.trialRun = null;
  view.sourceStates = Object.fromEntries(settings.sources.map((source) => {
    const { run, preview } = state.sourceStates[source.id] ?? {};
    const approved = hasApprovedScope(source);
    return [source.id, { run: validRun(run), preview: !approved && matchesPreview(source, preview) ? preview : null }];
  }));
  const sourceSettings = { ...settings, sources: settings.sources.map((source) => ({ ...source, scope: hasApprovedScope(source) ? source.scope : null })) };
  return { settings: sourceSettings, state: view, newSource: defaultSource, selectedSourceId, busy, cleanupPending: hasCleanupPending(store.root, state, youtube?.channel?.id), twitch: !!twitch?.secret,
    youtube: youtube ? { channel: youtube.channel, expiresAt: youtube.expiresAt } : null,
    pending: pending?.channel ?? null, directory: store.root, trialDirectory: trialDirectory(settings) };
}

const scheduleTimes = (settings) => [...new Set(settings.sources.filter((source) => source.auto).map((source) => source.time))].sort().join(',');

async function schedule(settings, mode) {
  const times = scheduleTimes(settings);
  mode ??= times ? 'Enable' : 'Disable';
  const result = await runTool(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', join(project, 'src', 'app-schedule.ps1'), '-Mode', mode, ...(times ? ['-At', times] : []), '-DataDirectory', store.root]);
  if (result.code !== 0) {
    const detail = /SCHEDULER_[A-Z_]+/.exec(result.stdout)?.[0];
    throw new AppError(`Windowsの定期実行を${times ? '登録' : '無効化'}できませんでした。タスク スケジューラの状態と、このユーザーの登録権限を確認してください。${detail ? ` (${detail})` : ''}`);
  }
}

const cleanup = () => cleanupPostedArchives(store).catch(() => {});

async function updateSettings(previous, next, forceSchedule = false) {
  const changed = forceSchedule || scheduleTimes(previous) !== scheduleTimes(next);
  if (changed) await schedule(next);
  try { await store.saveSettings(next); }
  catch (error) {
    if (changed) await schedule(previous).catch(() => {});
    throw error;
  }
}

function saveSourceSchedule(settings, source, enabled) {
  const scheduled = { ...source, auto: enabled, autoSince: enabled ? new Date().toISOString() : null };
  return updateSettings(settings, withSource(settings, scheduled), true);
}

const toolChecks = [['FFmpeg', 'ffmpeg.exe', '-version', 'yt-dlp.FFmpeg'], ['ffprobe', 'ffprobe.exe', '-version', 'yt-dlp.FFmpeg'],
  ['yt-dlp', 'yt-dlp.exe', '--version', 'yt-dlp.yt-dlp']];

async function benchmarkDevices(version, cpu, refresh) {
  const file = join(store.root, 'encoder-benchmarks.json');
  const key = JSON.stringify([1, version, cpu, cpus().length]);
  const saved = refresh ? null : await readJson(file, null).catch(() => null);
  const reusable = saved?.key === key && Array.isArray(saved.encoders) && Date.now() - saved.time < 7 * 86400000;
  const encoders = await probeEncoders(runTool, undefined, reusable ? saved.encoders : []);
  const time = reusable ? saved.time : Date.now();
  await replaceFile(file, JSON.stringify({ key, time, encoders })).catch(() => {});
  return encoders;
}

async function environment({ refresh = false, toolsOnly = false } = {}) {
  const tools = await Promise.all(toolChecks.map(async ([name, executable, arg]) => {
    const result = await runTool(executable, [arg]).catch(() => null);
    return { name, ready: result?.code === 0, version: result?.code === 0 ? result.stdout.split(/\r?\n/)[0].split(' Copyright')[0] : null };
  }));
  const silero = (await Promise.all(['.cache/silero_vad.onnx', 'node_modules/onnxruntime-node/package.json'].map((path) =>
    access(join(project, path)).then(() => true, () => false)))).every(Boolean);
  const ffmpeg = tools.find(tool => tool.name === 'FFmpeg');
  const cpu = cpus()[0]?.model.trim() || 'CPU';
  const encoders = ffmpeg.ready && !toolsOnly ? await benchmarkDevices(ffmpeg.version, cpu, refresh) : [];
  return { node: process.version, tools, silero, encoders, cpu };
}

async function installTools({ silero }) {
  const { tools, silero: sileroReady } = await environment({ toolsOnly: true });
  const packages = new Set(toolChecks.filter(([name]) => !tools.find((tool) => tool.name === name).ready).map((tool) => tool[3]));
  for (const id of packages) {
    const result = await runTool('winget.exe', ['install', '--exact', '--id', id, '--source', 'winget',
      '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity']).catch(() => null);
    if (result?.code !== 0) throw new AppError('WinGetで必要なツールを導入できませんでした。Windowsの「アプリ インストーラー」とネット接続を確認してください。');
  }
  if (silero === true && !sileroReady) await installSilero();
}

async function installSilero() {
  const result = await runTool(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', join(project, 'setup-silero.ps1')]);
  if (result.code !== 0) throw new AppError('Sileroを準備できませんでした。ネット接続とアプリのフォルダーへの書き込み権限を確認してください。');
}

const withoutSchedules = (settings) => ({ ...settings, sources: settings.sources.map((source) =>
  source.auto ? { ...source, auto: false, autoSince: null } : source) });

const commands = {
  status: () => status(),
  async 'save-source'(input) {
    const current = await store.settings();
    const source = saveSourceDraft(current, input);
    await updateSettings(current, withSource(current, source));
    return status(source.id);
  },
  async 'delete-source'({ sourceId }) {
    const current = await store.settings();
    if (!sourceId) throw new AppError('削除する取得設定を選んでください。');
    const source = findSource(current, sourceId);
    await updateSettings(current, { ...current, sources: current.sources.filter((item) => item.id !== source.id) });
    return status();
  },
  async 'save-edit'(input) {
    const current = await store.settings();
    await store.saveSettings({ ...current, edit: editSettings(input) });
    return status();
  },
  async 'save-twitch'(input) {
    const credentials = { client_id: String(input.clientId ?? '').trim(), client_secret: String(input.clientSecret ?? '').trim() };
    if (!credentials.client_id || !credentials.client_secret) throw new AppError('TwitchのClient IDとClient Secretを入力してください。');
    await twitchClient(credentials);
    await store.setAccount('twitch', {}, credentials);
    return status();
  },
  async 'connect-youtube'(input) {
    const cancellation = /^[0-9a-f]{32}$/.test(input.attempt) ? join(store.root, `oauth-cancel-${input.attempt}.signal`) : null;
    const controller = new AbortController();
    const cancelled = new AppError('Googleの承認待ちを取り消しました。');
    const checkCancellation = () => {
      if (cancellation && existsSync(cancellation)) controller.abort(cancelled);
    };
    const timer = cancellation ? setInterval(checkCancellation, 150) : null;
    try {
      checkCancellation();
      controller.signal.throwIfAborted();
      await store.setAccount('youtube-pending', {}, null);
      const candidate = await connectYouTube(input.path, input.path ? null : await store.secret('youtube'), { signal: controller.signal });
      checkCancellation();
      controller.signal.throwIfAborted();
      await store.setAccount('youtube-pending', { channel: candidate.channel, expiresAt: candidate.expiresAt }, candidate.secret);
      return status();
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return { ...await status(), oauthCancelled: true };
    } finally {
      clearInterval(timer);
      if (cancellation) await unlink(cancellation).catch(() => {});
    }
  },
  async 'confirm-youtube'(input) {
    const candidate = await store.account('youtube-pending');
    if (!candidate || input.channelId !== candidate.channel.id) throw new AppError('投稿先が変更されました。チャンネルを確認し直してください。');
    const active = await store.account('youtube');
    const current = await store.settings();
    if (active?.channel.id !== input.channelId && scheduleTimes(current)) await updateSettings(current, withoutSchedules(current));
    await store.setAccount('youtube', { channel: candidate.channel, expiresAt: candidate.expiresAt }, await store.secret('youtube-pending'));
    await store.setAccount('youtube-pending', {}, null);
    return status();
  },
  async 'disconnect-youtube'() {
    const current = await store.settings();
    if (scheduleTimes(current)) await updateSettings(current, withoutSchedules(current));
    await store.setAccount('youtube', {}, null);
    await store.setAccount('youtube-pending', {}, null);
    return status();
  },
  async 'approve-preview'(input) {
    const settings = await store.settings();
    const source = findSource(settings, input.sourceId);
    const { sourceStates } = await store.state();
    const preview = sourceStates[source.id]?.preview;
    if (!matchesPreview(source, preview) || input.checkedAt !== preview.checkedAt) throw new AppError('設定または候補が変わりました。もう一度「今すぐ確認」を押してください。');
    const account = await store.account('youtube');
    if (!account?.channel?.id) throw new AppError(needYouTube);
    const scope = { key: preview.scope, cutoff: preview.cutoff, ...(source.platform === 'youtube' ? { channelId: preview.channelId } : {}) };
    const approved = { ...source, scope };
    if (input.enableSchedule === true) {
      await saveSourceSchedule(settings, approved, true);
    } else {
      await store.saveSettings(withSource(settings, approved));
    }
    return status();
  },
  async 'set-auto'({ enabled, sourceId }) {
    const current = await store.settings();
    const source = findSource(current, sourceId);
    if (enabled === true) {
      if (!source.channel || !hasApprovedScope(source)) throw new AppError('先に「今すぐ確認」で初回の候補を確認してください。');
      if (!(await store.account('youtube'))?.channel?.id) throw new AppError(needYouTube);
    }
    await saveSourceSchedule(current, source, enabled === true);
    return status();
  },
  async check({ sourceId, previewOnly }) {
    try { await checkArchives(store, 'manual', { sourceId, previewOnly }); }
    finally { if (previewOnly !== true) await cleanup(); }
    return status();
  },
  async scheduled() {
    let result;
    try {
      result = await runScheduledSources(store);
      return result;
    }
    finally { if (!result?.skipped) await cleanup(); }
  },
  async 'set-trial-directory'({ path }) {
    if (typeof path !== 'string' || !isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory()) {
      throw new AppError('試し切りの保存先に、開けるフォルダーを選んでください。');
    }
    const settings = await store.settings();
    await store.saveSettings({ ...settings, trialDirectory: resolve(path) });
    return status();
  },
  async trial({ path, edit }) {
    if (typeof path !== 'string' || !path) throw new AppError('試し切りする動画を選んでください。');
    const settings = editSettings(edit);
    const [configuration, state] = await Promise.all([store.settings(), store.state()]);
    const persist = () => store.saveState(state);
    state.trialRun = {};
    await persist();
    try {
      const result = await withProgress(state.trialRun, persist, (progress) => cutMedia(path, trialDirectory(configuration), settings, progress));
      state.trial = { ...result, updatedAt: new Date().toISOString() };
    } finally {
      delete state.trialRun;
      await persist();
    }
    return status();
  },
  async 'post-archive-url'(input) {
    await postArchiveUrl(store, input);
    await cleanup();
    return status();
  },
  async 'cleanup-posted'() { await cleanup(); return status(); },
  async 'refresh-schedule'() {
    const settings = await store.settings();
    if (scheduleTimes(settings)) await schedule(settings, 'Refresh');
    return status();
  },
  environment,
  async 'install-tools'(input) { await installTools(input); return { installed: true }; },
  async 'install-silero'() {
    await installSilero();
    return environment();
  }
};

try {
  if (!Object.hasOwn(commands, action)) throw new AppError('未対応の操作です。');
  let raw = '';
  if (!['scheduled', 'status'].includes(action)) {
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
  }
  const data = await commands[action](raw.trim() ? JSON.parse(raw) : {});
  console.log(JSON.stringify({ ok: true, data }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: messageFor(error) }));
  process.exitCode = 1;
}
