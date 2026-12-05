import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { AppError, replaceFile } from './app-store.mjs';
import { postedVideoStatuses, youtubeClient } from './youtube.mjs';

const managedId = /^(?:\d+|youtube-[\w-]{11})$/;
const videoId = /^[\w-]{11}$/;
const samePath = (first, second) => relative(first, second) === '';

function managedFiles(root, job) {
  if (!managedId.test(job.id) || !job.original) return null;
  const folder = join(root, 'media', job.id);
  const original = join(folder, 'original.mp4');
  if (!samePath(job.original, original)) return null;
  const editRoot = join(folder, 'edits');
  const edited = job.edit?.media;
  const report = job.edit?.report;
  const inEditFolder = (path, name) => {
    const parts = relative(editRoot, path).split(sep);
    return parts.length === 2 && /^original-cut-\d+$/.test(parts[0]) && parts[1] === name;
  };
  const distinctEdit = edited && !samePath(edited, original) ? edited : null;
  if (distinctEdit && !inEditFolder(distinctEdit, 'trimmed.mp4')) return null;
  if (report && !inEditFolder(report, 'compare.html')) return null;
  return { original, edited: distinctEdit, report };
}

function cleanupCandidates(root, state, channelId) {
  if (!channelId) return [];
  return Object.values(state.jobs).filter((job) => job.status === 'posted' && videoId.test(job.videoId ?? '') &&
    !job.mediaRemovedAt && (!job.destinationId || job.destinationId === channelId) &&
    !job.processingFailed && managedFiles(root, job));
}

export function hasCleanupPending(root, state, channelId) {
  return cleanupCandidates(root, state, channelId).length > 0;
}

async function existingManagedFile(root, canonicalRoot, path) {
  if (!path) return null;
  try {
    const file = await lstat(path);
    if (!file.isFile() || !samePath(await realpath(path), join(canonicalRoot, relative(root, path)))) {
      throw new Error('Unexpected media path');
    }
    return path;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function removeMedia(root, files) {
  const canonicalRoot = await realpath(root);
  const [original, edited, report] = await Promise.all(Object.values(files).map((path) => existingManagedFile(root, canonicalRoot, path)));
  for (const path of [original, edited]) if (path) await unlink(path);
  if (report) {
    const html = await readFile(report, 'utf8');
    const updated = html.replace(/<div class="players">[\s\S]*?<\/div>/, '')
      .replace(/<p>「比較位置へ」で[^<]*<\/p>/, '')
      .replace(/<th scope="col">再生位置<\/th>/, '')
      .replace(/<td><button type="button" data-original=[\s\S]*?<\/button><\/td>/g, '')
      .replace(/ため、元動画を表示しています。/g, 'ため、元動画を投稿しました。');
    if (html !== updated) await replaceFile(report, updated);
  }
}

export async function cleanupPostedArchives(store, { connect = youtubeClient, statuses = postedVideoStatuses } = {}) {
  const [state, account] = await Promise.all([store.state(), store.account('youtube')]);
  const candidates = cleanupCandidates(store.root, state, account?.channel?.id);
  if (!candidates.length) return;
  let client;
  for (let start = 0; start < candidates.length; start += 50) {
    const batch = candidates.slice(start, start + 50);
    let results;
    try {
      client ??= await connect(account, await store.secret('youtube'));
      results = await statuses(client, [...new Set(batch.map((job) => job.videoId))]);
    } catch (error) {
      const detail = error instanceof AppError ? error.message : 'ネット接続とYouTubeへの接続を確認してください。';
      const message = `YouTubeで動画の処理完了を確認できず、PC側の動画の削除を保留しています。${detail}`;
      const affected = candidates.slice(start).filter((job) => job.cleanupCheckError !== message);
      if (affected.length) {
        affected.forEach((job) => { job.cleanupCheckError = message; });
        await store.saveState(state);
      }
      return;
    }
    for (const job of batch) {
      const recovered = Boolean(job.cleanupCheckError);
      delete job.cleanupCheckError;
      const status = results.get(job.videoId);
      if (['failed', 'rejected', 'deleted'].includes(status)) {
        job.processingFailed = true;
        const reason = status === 'deleted' ? '投稿した動画がYouTubeで削除されています。' : 'YouTubeで投稿した動画の処理に失敗しました。';
        job.cleanupError = `${reason}PC側の動画は残しています。YouTube Studioで動画の状態を確認してください。`;
        await store.saveState(state);
        continue;
      }
      if (status !== 'processed') {
        if (recovered) await store.saveState(state);
        continue;
      }
      try {
        await removeMedia(store.root, managedFiles(store.root, job));
        job.mediaRemovedAt = new Date().toISOString();
        job.original = null;
        if (job.edit) job.edit.media = null;
        job.cleanupError = null;
      } catch {
        job.cleanupError = '投稿は完了しましたが、PC側の動画の後処理に失敗しました。動画や比較レポートを開いている場合は閉じてください。次の確認時に再試行します。';
      }
      await store.saveState(state);
    }
  }
}
