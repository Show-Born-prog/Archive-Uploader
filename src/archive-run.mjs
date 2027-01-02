import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError, editSettings, findSource, firstSourceId, hasApprovedScope, messageFor, project, runTool, scopeOf } from './app-store.mjs';
import { archiveKey, downloadArchive, parseArchiveUrl } from './archive-source.mjs';
import { hasCompleteVideo } from './media-info.mjs';
import { listVods, twitchClient, vodFilter } from './twitch.mjs';
import { listYouTubeArchives, uploadVideo, youtubeClient } from './youtube.mjs';

export async function cutMedia(input, output, edit, progress, uploadRate = 0) {
  const detectorOption = edit.detector === 'silero' ? `--speech-threshold=${edit.speechThreshold}` : `--noise-db=${edit.noiseDb}`;
  const result = await runTool(process.execPath, [join(project, 'silence-cut.mjs'), '--json', '--output-dir', output,
    `--encoder=${edit.encoder ?? 'auto'}`, `--mode=${edit.processingMode ?? 'balanced'}`, `--detector=${edit.detector}`,
    detectorOption, `--min-silence=${edit.minSilence}`, `--keep=${edit.keep}`, '--', input], {
    env: { ...process.env, ARCHIVE_UPLOADER_UPLOAD_RATE: String(uploadRate) },
    onLine: progress && ((line) => {
      const match = /^ARCHIVE_RENDER (h264_nvenc|h264_qsv|h264_amf|libx264) (\S+)$/.exec(line);
      if (match) progress(Number(match[2]), match[1]);
    })
  });
  if (result.code !== 0) {
    const explanation = result.stderr.split(/\r?\n/).find((line) => line.startsWith('エラー  '))?.slice(5);
    throw new AppError(`無言カットに失敗しました。${explanation ? ` ${explanation}` : ' 動画と動作環境を確認してください。'}`);
  }
  return JSON.parse(result.stdout);
}

const phaseOf = (job) => job.edit ? 'upload' : job.original ? 'edit' : 'download';
const now = () => new Date().toISOString();
const usableFile = async (path, validate) => path &&
  await stat(path).then((info) => info.isFile() && info.size > 0, () => false) && validate(path);
const connectedYouTube = async (store, account) => youtubeClient(account, await store.secret('youtube'));
const needYouTube = '「接続」タブでYouTubeに接続し、投稿先チャンネルを確定してください。';

export async function withProgress(target, persist, work, timeField) {
  let pending;
  let lastSave = 0;
  target.progress = null;
  // Accumulate active transfer time across retries, excluding time between runs.
  const started = performance.now();
  const previous = target[timeField] ?? 0;
  const recordTime = () => {
    if (timeField) target[timeField] = previous + Math.round(performance.now() - started);
  };
  const report = (value, phase = null) => {
    const percent = Number.isFinite(value) ? Math.max(0, Math.min(99, Math.floor(value))) : null;
    if (target.progress?.percent === percent && target.progress?.phase === phase) return pending;
    const phaseChanged = target.progress?.phase !== phase;
    target.progress = { percent, phase };
    if (!pending && (phaseChanged || Date.now() - lastSave >= 1500)) {
      lastSave = Date.now();
      recordTime();
      pending = persist().catch(() => {}).finally(() => { pending = null; });
    }
    return pending;
  };
  try { return await work(report); }
  finally { recordTime(); await pending; target.progress = null; }
}

// Median of recent completed transfers, in bytes/ms. No network speed test.
export function recentUploadRate(jobs) {
  const rates = Object.values(jobs).filter(job => job.status === 'posted' && job.postedAt &&
    Number.isFinite(job.uploadBytes) && job.uploadBytes > 0 && Number.isFinite(job.uploadMs) && job.uploadMs > 0)
    .sort((a, b) => b.postedAt.localeCompare(a.postedAt)).slice(0, 5)
    .map(job => job.uploadBytes / job.uploadMs).sort((a, b) => a - b);
  if (!rates.length) return 0;
  const mid = Math.floor(rates.length / 2);
  return rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
}

async function processJob(job, store, client, edit, persist, mark, dependencies, jobs) {
  if ((job.destinationId && job.destinationId !== client.channel.id) || (job.upload && job.upload.channelId !== client.channel.id)) {
    throw new AppError('この動画は別のYouTubeチャンネルへの投稿処理が始まっています。元のチャンネルに再接続してください。');
  }
  const advance = async (stage) => {
    Object.assign(job, { status: stage, updatedAt: now() });
    await mark(stage, job);
  };
  const validate = dependencies.validateMedia ?? hasCompleteVideo;
  if (!job.upload && !await usableFile(job.original, validate)) {
    job.edit = null;
    await advance('download');
    job.original = await withProgress(job, persist, (progress) =>
      (dependencies.download ?? downloadArchive)(job, store.root, job.source && persist, undefined, progress), 'downloadMs');
    await persist();
  }
  if (!job.upload && !await usableFile(job.edit?.media, validate)) {
    job.edit = null;
    await advance('edit');
    job.edit = await withProgress(job, persist, (progress) =>
      (dependencies.cut ?? cutMedia)(job.original, join(store.root, 'media', job.id, 'edits'), edit, progress, recentUploadRate(jobs)));
    await persist();
  }
  await advance('upload');
  job.videoId = await withProgress(job, persist, (progress) =>
    (dependencies.upload ?? uploadVideo)(client, job, store.cipher, persist, progress), 'uploadMs');
  if (job.upload?.size) job.uploadBytes = job.upload.size;
  Object.assign(job, { upload: null, status: 'posted', destinationId: client.channel.id, postedAt: now() });
}

export async function postArchiveUrl(store, input, dependencies = {}) {
  const source = parseArchiveUrl(input.url);
  const edit = editSettings(input.edit);
  const account = await store.account('youtube');
  if (!account?.channel?.id) throw new AppError(needYouTube);
  if (account.channel.id !== input.channelId) throw new AppError('投稿先が変更されました。表示されたチャンネルを確認して、もう一度実行してください。');

  const state = await store.state();
  const persist = () => store.saveState(state);
  const key = archiveKey(source);
  const job = state.jobs[key] ??= { id: key, title: source.platform === 'youtube' ? `YouTube ${source.id}` : `Twitch VOD ${source.id}`, createdAt: now() };
  job.source = source;
  state.urlJobId = key;
  if (job.videoId) { await persist(); return; }
  job.editSettings ??= edit;
  job.destinationId ??= job.upload?.channelId ?? account.channel.id;
  Object.assign(job, { status: 'connect', error: null, updatedAt: now() });
  await persist();
  try {
    const client = await (dependencies.youtube ?? (() => connectedYouTube(store, account)))();
    await processJob(job, store, client, job.editSettings, persist, persist, dependencies, state.jobs);
  } catch (error) {
    Object.assign(job, { status: 'failed', error: messageFor(error) });
  }
  job.updatedAt = now();
  await persist();
}

function pendingArchivesForSource(jobs, source, cutoff) {
  const fromYouTube = source.platform === 'youtube';
  const filter = vodFilter(source);
  return Object.values(jobs).filter((job) => {
    const youtubeJob = job.source?.platform === 'youtube';
    const sameChannel = fromYouTube ? youtubeJob && job.channelId === source.scope.channelId : !youtubeJob && job.channel === source.channel;
    if (job.videoId || !sameChannel) return false;
    if (job.upload && (job.sourceIds ?? [firstSourceId]).includes(source.id)) return true;
    return Date.parse(job.createdAt) >= Date.parse(cutoff) && ((fromYouTube && !source.keywords) || filter.match(job));
  }).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function checkArchives(store, mode, dependencies = {}) {
  const twitch = dependencies.twitch ?? (async () => twitchClient(await store.secret('twitch')));
  const connectYouTube = dependencies.youtube ?? (async () => connectedYouTube(store, await store.account('youtube')));
  let youtubeConnection;
  const youtube = () => youtubeConnection ??= connectYouTube();
  const settings = await store.settings();
  const source = findSource(settings, dependencies.sourceId);
  const approved = hasApprovedScope(source);
  if (dependencies.previewOnly === true && approved) return { skipped: true };
  if (mode === 'scheduled' && !source.auto) return { skipped: true };
  const state = await store.state();
  const persist = () => store.saveState(state);
  const sourceState = state.sourceStates[source.id] ??= {};
  const scope = scopeOf(source);
  const fromYouTube = source.platform === 'youtube';
  const preview = !approved;
  const startedAt = now();
  const cutoff = approved ? source.scope.cutoff : new Date(Date.now() - source.days * 86400000).toISOString();
  const run = { sourceId: source.id, channel: source.channel, mode, startedAt, finishedAt: null, stage: 'scan', count: 0, posted: 0, failed: 0 };
  state.run = sourceState.run = run;
  if (preview) sourceState.preview = null;
  await persist();

  async function scan() {
    if (!source.channel) throw new AppError('取得元のチャンネルを入力して保存してください。');
    if (mode === 'scheduled' && !approved) throw new AppError('アプリで初回の候補を確認してください。');
    const skip = (id) => Boolean(state.jobs[id]?.videoId);
    if (fromYouTube) return listYouTubeArchives(await youtube(), approved ? source : { ...source, scope: null }, cutoff, { skip });
    return listVods(await twitch(), source, cutoff, { categoryCache: state.categoryCache ??= {}, inspectCategories: dependencies.inspectCategories, skip });
  }

  try {
    if (preview) {
      const candidates = await scan();
      sourceState.preview = { ...candidates, scope, cutoff, checkedAt: now(), revision: source.scopeRevision };
      Object.assign(run, { stage: 'preview', count: candidates.videos.length });
      return { preview: true };
    }
    // Continue approved jobs even if the source listing is temporarily unavailable.
    let scanError;
    const { videos, unverifiedCategories } = await scan().catch((error) => {
      scanError = messageFor(error);
      return { videos: [], unverifiedCategories: 0 };
    });
    run.unverifiedCategories = unverifiedCategories;
    for (const { streamId, ...video } of videos) {
      const job = state.jobs[video.id] ??= { status: 'queued', updatedAt: now() };
      const previousSources = job.sourceIds ?? (job.channel ? [firstSourceId] : []);
      Object.assign(job, video, { channel: job.channel ?? source.channel, sourceIds: [...new Set([...previousSources, source.id])] });
    }
    const queue = pendingArchivesForSource(state.jobs, source, cutoff);
    run.count = queue.length;
    const markRun = async (stage, job = null) => {
      Object.assign(run, { stage, jobId: job?.id ?? null, title: job?.title ?? null });
      await persist();
    };
    if (queue.length) {
      await markRun('connect');
      const client = await youtube();
      for (const job of queue) {
        job.error = null;
        try {
          await processJob(job, store, client, job.editSettings ?? settings.edit, persist, markRun, dependencies, state.jobs);
          run.posted++;
        } catch (error) {
          job.status = 'failed';
          job.error = messageFor(error);
          run.failed++;
        }
        job.updatedAt = now();
        await persist();
      }
    }
    if (scanError) throw new AppError(scanError);
    await markRun(run.failed ? 'failed' : 'done');
    return { posted: run.posted, failed: run.failed, ...(unverifiedCategories ? { unverifiedCategories } : {}) };
  } catch (error) {
    Object.assign(run, { stage: 'failed', error: messageFor(error) });
    throw error;
  } finally {
    run.finishedAt = now();
    await persist();
  }
}

function latestSlot(time, now) {
  const [hour, minute] = time.split(':').map(Number);
  const due = new Date(now);
  due.setHours(hour, minute, 0, 0);
  if (due > now) due.setDate(due.getDate() - 1);
  return due.toISOString();
}

export async function runScheduledSources(store, { clock = () => new Date(), check = checkArchives } = {}) {
  const { sources } = await store.settings();
  const attempted = new Set();
  let posted = 0;
  let unsuccessful = 0;
  let state = await store.state();
  while (true) {
    const now = clock();
    const next = sources.filter((source) => source.auto).map((source) => ({ source, slot: latestSlot(source.time, now) }))
      .filter(({ source, slot }) => !attempted.has(`${source.id}/${slot}`) &&
        slot >= (source.autoSince ?? '') && slot > (state.sourceStates[source.id]?.lastScheduledSlot ?? ''))
      .sort((a, b) => a.slot.localeCompare(b.slot))[0];
    if (!next) break;
    const { source, slot } = next;
    attempted.add(`${source.id}/${slot}`);
    const result = await check(store, 'scheduled', { sourceId: source.id }).catch(() => null);
    state = await store.state();
    posted += result?.posted ?? 0;
    if (!result || result.failed || result.unverifiedCategories || result.skipped) {
      unsuccessful++;
    } else {
      const sourceState = state.sourceStates[source.id] ??= {};
      sourceState.lastScheduledSlot = slot;
      await store.saveState(state);
    }
  }
  if (unsuccessful) throw new AppError(`${unsuccessful}件の取得設定で確認または処理を完了できませんでした。アプリで処理状況を確認してください。`);
  return attempted.size ? { posted } : { skipped: true };
}

export function publicState({ categoryCache, jobs, urlJobId, ...state }, busy) {
  const publicJob = (job) => ({
    id: job.id, title: job.title, channel: job.channel, status: job.status, error: job.error, next: phaseOf(job),
    videoId: job.videoId, edit: job.edit, createdAt: job.createdAt, updatedAt: job.updatedAt, categories: job.categories,
    source: job.source, postedAt: job.postedAt, downloadMs: job.downloadMs, uploadMs: job.uploadMs,
    mediaRemovedAt: job.mediaRemovedAt, processingFailed: job.processingFailed, cleanupError: job.cleanupError || job.cleanupCheckError
  });
  const job = jobs[urlJobId];
  const urlJob = job ? publicJob(job) : null;
  if (urlJob && busy) urlJob.progress = job.progress;
  if (urlJob && !busy && ['connect', 'download', 'edit', 'upload'].includes(urlJob.status)) {
    Object.assign(urlJob, { status: 'failed', error: '前回の処理が途中で終了しました。同じURLで再開できます。' });
  }
  return { ...state, uploadRate: recentUploadRate(jobs), activeProgress: busy ? jobs[state.run?.jobId]?.progress ?? null : null,
    urlJob, jobs: Object.values(jobs).filter((entry) => !entry.source || entry.channel)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(publicJob) };
}
