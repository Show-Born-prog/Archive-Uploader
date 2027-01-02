import { unlink } from 'node:fs/promises';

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

// Use the same workload and time base for every device. Run sequentially so
// concurrent probes don't compete for the same decoder or system memory.
export async function probeEncoders(run) {
  const available = [];
  for (const [codec, { name, init }] of Object.entries(hardware)) {
    let device;
    const start = performance.now();
    const result = await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'verbose',
      '-benchmark', '-progress', 'pipe:1', '-nostats', ...init,
      '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=60', '-frames:v', '120',
      '-fps_mode', 'vfr', '-enc_time_base:v', '1:90000', '-c:v', codec,
      ...hardwareArgs(codec, processingModes.balanced, 8_000_000), '-f', 'null', '-'], {
      signal: AbortSignal.timeout(5000),
      onLine(line) {
        const match = /GPU #\d+ - <([^>]+)>|Using device [\da-f]+:[\da-f]+ \((.+)\)\./i.exec(line);
        if (match) device = (match[1] || match[2]).trim();
      }
    }).catch(() => null);
    if (result?.code !== 0 || !/^frame=120\s*$/m.test(result.stdout)) continue;
    const elapsed = Number(/rtime=([\d.]+)s/.exec(result.stderr)?.[1]) * 1000;
    available.push({ codec, device: device || name, ms: Math.round(elapsed || performance.now() - start) });
  }
  return available.sort((a, b) => a.ms - b.ms);
}

export async function encoderOrder(choice, run, detected = process.env.ARCHIVE_UPLOADER_ENCODERS) {
  if (choice === 'cpu') return [];
  const available = detected === undefined ? (await probeEncoders(run)).map(item => item.codec) : detected.split(',');
  return [...new Set(available)].filter(codec => Object.hasOwn(hardware, codec) && (choice === 'auto' || codec === choice));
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
  for (const encoder of encoders) {
    try {
      const duration = await attempt(encoder, hardwareArgs(encoder, profile, hardwareBitrate(video)), hardware[encoder].init);
      return { encoder, duration };
    } catch (error) {
      // Retrying a long export won't fix a full disk or an inaccessible file.
      if (error.code || /No space left on device|Permission denied|Input\/output error|File exists/i.test(error.message)) throw error;
      await unlink(output).catch((failure) => { if (failure.code !== 'ENOENT') throw failure; });
    }
  }
  const duration = await attempt('libx264', ['-preset', profile.x264, '-crf', profile.crf, '-pix_fmt', 'yuv420p'], []);
  return { encoder: 'libx264', duration };
}
