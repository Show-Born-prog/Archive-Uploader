import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AppError, runTool, vodUrl } from './app-store.mjs';
import { hasCompleteVideo } from './media-info.mjs';

export const twitchSource = (id) => ({ platform: 'twitch', id, url: vodUrl(id) });
export const youtubeSource = (id) => ({ platform: 'youtube', id, url: `https://www.youtube.com/watch?v=${id}` });
export const archiveKey = (source) => source.platform === 'youtube' ? `youtube-${source.id}` : source.id;

export function parseArchiveUrl(input) {
  const invalid = 'YouTubeまたはTwitchの配信アーカイブ1本のURLを入力してください。';
  let url;
  try { if (typeof input === 'string') url = new URL(input.trim()); } catch { }
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) throw new AppError(invalid);
  const path = url.pathname.replace(/\/$/, '');
  if (['twitch.tv', 'www.twitch.tv', 'm.twitch.tv', 'go.twitch.tv'].includes(url.hostname)) {
    const match = /^\/videos\/(\d{1,20})$/.exec(path);
    if (match) return twitchSource(match[1].replace(/^0+(?=\d)/, ''));
  }
  let id;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname)) {
    id = path === '/watch' ? url.searchParams.get('v') : /^\/live\/([^/]+)$/.exec(path)?.[1];
  } else if (url.hostname === 'youtu.be') {
    id = /^\/([^/]+)$/.exec(path)?.[1];
  }
  if (/^[\w-]{11}$/.test(id ?? '')) return youtubeSource(id);
  throw new AppError(invalid);
}

function extractorFlags({ platform }) {
  const flags = ['--ignore-config', '--no-cookies', '--no-cookies-from-browser', '--no-playlist', '--no-progress',
    '--encoding', 'utf-8', '--socket-timeout', '15', '--extractor-retries', '1'];
  if (platform === 'youtube') flags.push('--use-extractors', 'youtube', '--js-runtimes', `node:${process.execPath}`);
  return flags;
}

function extractionError(result, platform, downloading = false) {
  const service = platform === 'youtube' ? 'YouTube' : 'Twitch';
  const detail = result.stderr ?? '';
  if (/(?:no space left on device|not enough (?:space|disk space)|WinError 112|Errno 28)/i.test(detail)) {
    return new AppError('動画の保存先に空き容量がありません。空き容量を確保して再実行してください。');
  }
  if (platform === 'youtube' && /sign in to confirm|this video is private|members.only|login required/i.test(detail)) {
    return new AppError('YouTubeからログインを求められました。ログインせずに視聴できるアーカイブでお試しください。');
  }
  if (platform === 'youtube' && /(?:unsupported|no supported) JavaScript runtime|\bnode .*\bunsupported\b|signature solving failed/i.test(detail)) {
    return new AppError('YouTubeの動画情報を読み取れません。最新版のyt-dlpと、Node.js 22以降またはDeno 2.3以降を確認してください。');
  }
  const responseCode = /HTTP(?: Error| status(?: code)?)[: ]+(\d{3})\b/i.exec(detail)?.[1];
  if (platform === 'youtube' && downloading && responseCode === '403') {
    return new AppError('YouTubeが動画の転送を拒否しました（HTTP 403）。yt-dlpを最新版に更新してから再実行してください。');
  }
  if (responseCode) {
    const operation = downloading ? '動画のダウンロード' : 'アーカイブの確認';
    return new AppError(`${service}の${operation}が失敗しました（HTTP ${responseCode}）。時間をおいて再実行してください。`);
  }
  if (/timed out|connection (?:reset|aborted|closed|refused)|(?:failed|unable) to resolve|network is unreachable/i.test(detail)) {
    return new AppError(`${service}との通信に失敗しました。ネット接続を確認して再実行してください。`);
  }
  if (downloading) return new AppError(`${service}の動画のダウンロードが途中で止まりました。時間をおいて再実行してください。`);
  return new AppError(`${service}のアーカイブを取得できません。公開状態、配信終了後の処理状況、ネット接続を確認してください。`);
}

export async function inspectArchive(source, channel, run = runTool) {
  const result = await run('yt-dlp.exe', [...extractorFlags(source), '--skip-download', '--dump-single-json', '--', source.url]);
  if (result.code !== 0) throw extractionError(result, source.platform);
  let info;
  try { info = JSON.parse(result.stdout); }
  catch { throw new AppError('アーカイブの情報を読み取れませんでした。'); }
  const id = source.platform === 'twitch' ? String(info?.id).replace(/^v/, '') : info?.id;
  const owner = source.platform === 'youtube' ? info?.channel_id : info?.uploader_id?.toLowerCase();
  if (id !== source.id || (channel && owner !== channel) ||
      info.live_status !== 'was_live' || info.is_live !== false ||
      ['private', 'premium_only', 'subscriber_only', 'needs_auth'].includes(info.availability)) {
    throw new AppError('配信が終了し、ログインせず視聴できるアーカイブのURLを指定してください。');
  }
  return info;
}

export async function downloadArchive(job, root, saveMetadata, run = runTool, progress) {
  const source = job.source ?? twitchSource(job.id);
  const directory = join(root, 'media', job.id);
  const media = join(directory, 'original.mp4');
  const downloaded = join(directory, 'download.mp4');
  const exists = (file) => stat(file).then((entry) => entry.isFile(), () => false);
  if (await exists(media) && await hasCompleteVideo(media, run)) return media;
  const { title } = await inspectArchive(source, source.platform === 'youtube' ? job.channelId : job.channel, run);
  if (saveMetadata && typeof title === 'string' && title.trim()) {
    job.title = title.trim();
    await saveMetadata();
  }
  await mkdir(directory, { recursive: true });
  const flags = [...extractorFlags(source), '--abort-on-unavailable-fragments'];
  if (await exists(downloaded)) {
    if (await hasCompleteVideo(downloaded, run)) {
      await rename(downloaded, media);
      return media;
    }
    await unlink(downloaded);
    flags.push('--force-overwrites');
  }
  if (source.platform === 'youtube') flags.push('--retry-sleep', 'http:exp=1:8', '--retry-sleep', 'fragment:exp=1:8');
  if (progress) flags.push('--progress', '--newline', '--progress-delta', '1',
    '--progress-template', 'download:ARCHIVE_PROGRESS %(info.vcodec)s %(info.acodec)s %(progress._percent_str)s',
    '--progress-template', 'postprocess:ARCHIVE_MERGE');
  const result = await run('yt-dlp.exe', [...flags, '--no-simulate', '--match-filters', 'live_status = was_live',
    '--merge-output-format', 'mp4', '--remux-video', 'mp4', '--paths', directory, '--output', 'download.%(ext)s',
    '--print', 'after_move:filepath', '--', source.url], { onLine: progress && ((line) => {
      if (line === 'ARCHIVE_MERGE') return progress(null, 'merge');
      const match = /^ARCHIVE_PROGRESS (\S+) (\S+)\s+(?:(\d+(?:\.\d+)?)%|(?:N\/A|Unknown)(?:%?)?)$/i.exec(line.trim());
      if (!match) return;
      const [, video, audio, percent] = match;
      progress(percent === undefined ? null : Number(percent), video === 'none' ? 'audio' : audio === 'none' ? 'video' : null);
    }) });
  if (result.code !== 0) throw extractionError(result, source.platform, true);
  const finalPath = result.stdout.split(/[\r\n]/).filter((line) => line && !line.startsWith('ARCHIVE_')).at(-1);
  if (resolve(finalPath || '.') !== resolve(downloaded) || !await exists(downloaded)) {
    throw new AppError('アーカイブの動画ファイルを取得できませんでした。配信終了後の処理状況と保存先の空き容量を確認してください。');
  }
  if (!await hasCompleteVideo(downloaded, run)) {
    throw new AppError('取得した動画の映像が途中で終わっているか、ファイルを読み取れません。再実行すると、最初から取得し直します。');
  }
  await rename(downloaded, media);
  return media;
}
