import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rankEncoders } from './ui/encoder-ranking.mjs';

export const processingModes = {
  quality: { label: '高画質', nvenc: 'p5', qsv: 'slow', amf: 'quality', rate: 1.25, x264: 'medium', crf: '18' },
  balanced: { label: 'バランス', nvenc: 'p4', qsv: 'medium', amf: 'balanced', rate: 1, x264: 'fast', crf: '20' },
  speed: { label: '高速', nvenc: 'p2', qsv: 'veryfast', amf: 'speed', rate: 1, x264: 'veryfast', crf: '22' }
};

const hardware = {
  h264_nvenc: { name: 'NVIDIA NVENC', init: [], preset: 'nvenc' },
  h264_qsv: { name: 'Intel Quick Sync', init: ['-init_hw_device', 'd3d11va=intel:,vendor_id=0x8086',
    '-init_hw_device', 'qsv=qs@intel'], preset: 'qsv' },
  h264_amf: { name: 'AMD AMF', init: ['-init_hw_device', 'd3d11va=amd:,vendor_id=0x1002'], preset: 'amf' }
};
export const encoderChoices = ['auto', 'cpu', ...Object.keys(hardware)];

function hardwareArgs(codec, profile, bitrate) {
  const rate = Math.round(bitrate * profile.rate);
  return [codec === 'h264_amf' ? '-quality' : '-preset', profile[hardware[codec].preset],
    '-b:v', String(rate),
    ...(codec === 'h264_nvenc' && profile === processingModes.speed
      ? ['-maxrate', String(Math.round(rate * 1.1)), '-bufsize', String(rate * 2)] : []),
    '-pix_fmt', codec === 'h264_qsv' ? 'nv12' : 'yuv420p'];
}

const cpu = 'libx264';
const sampleSource = 'testsrc2=s=1920x1080:r=60';
const probeFlags = ['-hide_banner', '-nostdin', '-nostats', '-progress', 'pipe:1'];
const complete = (result, frames) => result?.code === 0 &&
  Number([...result.stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]) === frames;

function encoderArgs(codec, profile, bitrate) {
  return codec === cpu ? ['-preset', profile.x264, '-crf', profile.crf, '-pix_fmt', 'yuv420p']
    : hardwareArgs(codec, profile, bitrate);
}

async function measureQuality(run, file) {
  const result = await run('ffmpeg', [...probeFlags, '-i', file, '-f', 'lavfi', '-i', sampleSource + ':d=2',
    '-lavfi', '[0:v]settb=1/60,setpts=N[out];[out][1:v]ssim=shortest=1', '-f', 'null', '-'],
    { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const ssim = complete(result, 120) ? Number(/SSIM .*?All:([\d.]+)/.exec(result.stderr)?.[1]) : NaN;
  return ssim >= 0 && ssim <= 1 ? ssim : null;
}

// Measure one encoder at a time. SSIM runs separately so decoding and scoring
// do not count toward export time. Only synthetic, silent video goes to disk.
export async function probeEncoders(run, modes = ['balanced', 'quality', 'speed'], cached = []) {
  const folder = await mkdtemp(join(tmpdir(), 'archive-encoder-')).catch(() => null);
  if (!folder) return [];
  const available = [];
  try {
    const file = join(folder, 'sample.mp4');
    for (const [codec, { name, init }] of Object.entries({ ...hardware, [cpu]: { name: 'CPU', init: [] } })) {
      let device = name;
      let samples = {};
      const previous = cached.find(item => item?.codec === codec && modes.every(mode =>
        item.samples?.[mode]?.ms > 0 && item.samples[mode].bytes > 0));
      for (const mode of previous ? ['check', ...modes] : modes) {
        const frames = mode === 'check' ? 3 : mode === 'speed' ? 240 : 120;
        const start = performance.now();
        const result = await run('ffmpeg', [...probeFlags, '-loglevel', 'verbose', '-benchmark', ...init,
          '-f', 'lavfi', '-i', sampleSource, '-frames:v', String(frames), '-fps_mode', 'vfr', '-enc_time_base:v', '1:90000', '-c:v', codec,
          ...encoderArgs(codec, processingModes[mode] ?? processingModes.balanced, 8_000_000), '-y', file], {
          signal: AbortSignal.timeout(10000),
          onLine(line) {
            const match = /GPU #\d+ - <([^>]+)>|Using device [\da-f]+:[\da-f]+ \((.+)\)\./i.exec(line);
            if (match) device = (match[1] || match[2]).trim();
          }
        }).catch(() => null);
        if (!complete(result, frames)) {
          if (!Object.keys(samples).length) break;
          continue;
        }
        if (mode === 'check') {
          if (device !== previous.device) continue;
          samples = previous.samples;
          break;
        }
        const elapsed = Number(/rtime=([\d.]+)s/.exec(result.stderr)?.[1]) * 1000;
        const ms = Math.max(1, Math.round(elapsed || performance.now() - start));
        const bytes = Number([...result.stdout.matchAll(/^total_size=(\d+)/gm)].at(-1)?.[1]);
        if (!(bytes > 0)) continue;
        const ssim = mode === 'speed' ? null : await measureQuality(run, file);
        samples[mode] = { ms, bytes, ssim };
      }
      if (Object.keys(samples).length) available.push({ codec, device, samples });
    }
    return available;
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 2 });
  }
}

export async function encoderOrder(choice, mode, run, detected = process.env.ARCHIVE_UPLOADER_BENCHMARKS,
  uploadBytesPerMs = Number(process.env.ARCHIVE_UPLOADER_UPLOAD_RATE)) {
  if (choice === 'cpu') return [cpu];
  let encoders;
  try { if (detected) encoders = JSON.parse(detected); } catch {}
  if (choice !== 'auto') {
    const unavailable = Array.isArray(encoders) && !encoders.some(item => item?.codec === choice);
    return unavailable ? [cpu] : [choice, cpu];
  }
  if (!Array.isArray(encoders)) encoders = await probeEncoders(run, [mode]);
  const ranked = rankEncoders(encoders.filter(item => item?.samples &&
    (item.codec === cpu || Object.hasOwn(hardware, item.codec))), mode, uploadBytesPerMs);
  return [...new Set([...ranked.map(item => item.codec), cpu])];
}

// Use the video track's rate when available. Containers such as MKV often
// omit it, so estimate from pixels/second and bound extreme metadata.
export function hardwareBitrate(video) {
  const [num, den] = String(video.avg_frame_rate).split('/').map(Number);
  const fps = num / den;
  const pixelsPerSecond = video.width * video.height * (fps > 0 && Number.isFinite(fps) ? Math.min(fps, 120) : 30);
  const estimate = Math.max(500_000, Math.min(60_000_000, pixelsPerSecond * 0.08));
  const source = Number(video.bit_rate);
  return Math.round(source > 0 ? Math.min(estimate * 2, Math.max(estimate / 2, source)) : estimate);
}

export async function encodeVideo(encoders, video, output, attempt, mode = 'balanced') {
  const profile = processingModes[mode];
  const order = [...new Set([...encoders, cpu])];
  for (const encoder of order) {
    try {
      const duration = await attempt(encoder, encoderArgs(encoder, profile, hardwareBitrate(video)), hardware[encoder]?.init ?? []);
      return { encoder, duration };
    } catch (error) {
      // Retrying a long export won't fix a full disk or an inaccessible file.
      if (encoder === order.at(-1) || error.code || /No space left on device|Permission denied|Input\/output error|File exists/i.test(error.message)) throw error;
      await unlink(output).catch((failure) => { if (failure.code !== 'ENOENT') throw failure; });
    }
  }
}
