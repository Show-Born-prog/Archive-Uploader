import { AppError, runTool } from './app-store.mjs';

class MediaError extends AppError {}

export async function probeMedia(file, run = runTool) {
  const result = await run('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', file
  ]);
  let info;
  try { if (result.code === 0 && !result.stderr) info = JSON.parse(result.stdout); }
  catch { }
  if (!Array.isArray(info?.streams) || !info.format) throw new MediaError('動画を読み取れませんでした。');
  const video = info.streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = info.streams.find((stream) => stream.codec_type === 'audio');
  if (!video || !audio) throw new MediaError('映像と音声の両方がある動画ファイルを指定してください。');

  const offset = Number(info.format.start_time ?? 0);
  const startTime = (stream) => Math.max(0, Number(stream.start_time ?? offset) - offset);
  const reportedDuration = Number(info.format.duration);
  const endTime = (stream) => Number(stream.duration) > 0
    ? startTime(stream) + Number(stream.duration) : reportedDuration;
  const videoEnd = endTime(video);
  const duration = Math.max(videoEnd, endTime(audio));
  if (!Number.isFinite(duration) || duration <= 0) throw new MediaError('動画の長さを取得できませんでした。');
  return { video, audio, videoEnd, start: startTime(video), duration, displayedDuration: reportedDuration || duration };
}

export function requireVideoEnd(media, expected = 0) {
  // Allow small differences in track endings and container rounding.
  const end = Math.max(expected, media.duration);
  if (end - media.videoEnd > 2) throw new MediaError('動画の映像トラックが途中で終わっています。');
}

export async function hasCompleteVideo(file, run = runTool) {
  try {
    requireVideoEnd(await probeMedia(file, run));
    return true;
  } catch (error) {
    if (error instanceof MediaError) return false;
    throw error;
  }
}
