import { unlink } from 'node:fs/promises';

// Use the video track's rate when available. Containers such as MKV often
// omit it, so estimate from pixels/second and bound extreme metadata.
export function nvencBitrate(video) {
  const [num, den] = String(video.avg_frame_rate).split('/').map(Number);
  const fps = num / den;
  const pixelsPerSecond = video.width * video.height * (fps > 0 && Number.isFinite(fps) ? Math.min(fps, 120) : 30);
  const estimate = Math.max(500_000, Math.min(60_000_000, pixelsPerSecond * 0.08));
  const source = Number(video.bit_rate);
  return Math.round(source > 0 ? Math.min(estimate * 2, Math.max(estimate / 2, source)) : estimate);
}

export async function encodeVideo(mode, video, output, attempt) {
  // The actual export also tests the driver, available sessions and frame size.
  if (mode === 'auto') {
    try {
      const duration = await attempt('h264_nvenc', ['-preset', 'p4', '-b:v', String(nvencBitrate(video))]);
      return { encoder: 'h264_nvenc', duration };
    } catch (error) {
      // Retrying a long export won't fix a full disk or an inaccessible file.
      if (error.code || /No space left on device|Permission denied|Input\/output error|File exists/i.test(error.message)) throw error;
      await unlink(output).catch((failure) => { if (failure.code !== 'ENOENT') throw failure; });
    }
  }
  const duration = await attempt('libx264', ['-preset', 'fast', '-crf', '20']);
  return { encoder: 'libx264', duration };
}
