import { spawn } from 'node:child_process';
import { mkdir, realpath, rename, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, join, parse, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeMedia, requireVideoEnd } from './src/media-info.mjs';
import { encodeVideo, encoderChoices, encoderOrder, processingModes } from './src/video-encoder.mjs';
import { runTool } from './src/app-store.mjs';
import { findSpeechGaps } from './src/silero.mjs';
import { buildReport, timecode } from './src/report.mjs';

const projectDir = fileURLToPath(new URL('.', import.meta.url));
const ticksPerSecond = 50;
const defaultNoiseDb = -30;
const inputFlags = ['-hide_banner', '-nostdin', '-copyts', '-start_at_zero'];
const localInput = ['-protocol_whitelist', 'file,pipe'];

function run(tool, args, { onStderr = () => {}, onStdout } = {}) {
  const child = spawn(tool, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  let output = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors = (errors + chunk).slice(-3000);
    onStderr(chunk);
  });
  if (!onStdout) {
    child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  }
  const done = new Promise((resolve, reject) => {
    child.once('error', (error) => {
      reject(error.code === 'ENOENT' ? new Error(`${tool} が見つかりません。PATH を確認してください。`) : error);
    });
    child.once('close', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${tool} が終了しました (${code})。\n${errors.trim()}`));
    });
  });
  if (!onStdout) return done;
  let cancelledByConsumer = false;
  const consumed = onStdout(child.stdout).catch((error) => {
    if (child.exitCode === null && child.signalCode === null) cancelledByConsumer = child.kill();
    throw error;
  });
  return Promise.allSettled([done, consumed]).then(([processResult, streamResult]) => {
    if (processResult.status === 'rejected' && !cancelledByConsumer) throw processResult.reason;
    if (streamResult.status === 'rejected') throw streamResult.reason;
    return streamResult.value;
  });
}

function alignedAudio(sampleRate, duration) {
  return `aresample=${sampleRate}:async=1:first_pts=0,apad,atrim=end=${duration}`;
}

async function findQuietGaps(input, media, options) {
  const gaps = [];
  let pending = '';
  let start;
  const scan = (chunk) => {
    pending += chunk;
    const lines = pending.split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      const event = /silence_(start|end):\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(line);
      if (!event) continue;
      if (event[1] === 'start') start = Number(event[2]);
      else if (start !== undefined) {
        gaps.push([start, Number(event[2])]);
        start = undefined;
      }
    }
  };
  await run('ffmpeg', [...inputFlags, '-loglevel', 'info', '-nostats', ...localInput, '-i', input,
    '-map', `0:${media.audio.index}`, '-af', `${alignedAudio(48000, media.duration)},silencedetect=n=${options.noiseDb}dB:d=${options.minSilence}`,
    '-f', 'null', '-'], { onStderr: scan });
  scan('\n');
  if (start !== undefined) gaps.push([start, media.duration]);
  return gaps;
}

function planCuts(gaps, media, { minSilence, keep }) {
  // Round inward so boundaries never remove more of a gap than requested.
  const cuts = [];
  let removed = 0;
  for (const [gapStart, gapEnd] of gaps) {
    const start = Math.max(media.start, gapStart);
    const end = Math.min(media.duration, gapEnd);
    if (end - start + 1e-6 < minSilence) continue;
    const fromTick = Math.ceil((start + keep / 2) * ticksPerSecond - 1e-7);
    const toTick = Math.floor((end - keep / 2) * ticksPerSecond + 1e-7);
    if (toTick <= fromTick) continue;
    const length = toTick - fromTick;
    cuts.push({ start, end, fromTick, toTick, from: fromTick / ticksPerSecond, to: toTick / ticksPerSecond,
      at: (fromTick - removed) / ticksPerSecond, remaining: end - start - length / ticksPerSecond });
    removed += length;
  }
  return cuts;
}

function cutExpression(cuts, position, boundary, during, outside) {
  // A balanced expression keeps per-frame work logarithmic in the number of edits.
  function timeRange(first, last) {
    if (first === last) return outside(first);
    const middle = Math.floor((first + last) / 2);
    const cut = cuts[middle];
    return `if(lt(${position},${boundary(cut.fromTick)}),${timeRange(first, middle)},if(lt(${position},${boundary(cut.toTick)}),${during(middle)},${timeRange(middle + 1, last)}))`;
  }
  return timeRange(0, cuts.length);
}

async function render(input, output, [videoFilter, audioFilter], media, cuts, outputSeconds, options, progress) {
  const seconds = (tick) => tick / ticksPerSecond;
  const selectVideo = cutExpression(cuts, 't', seconds, () => 0, () => 1);
  const selectAudio = cutExpression(cuts, 'n', (tick) => tick, () => 0, () => 1);
  const removedAt = (index) => index === 0 ? 0 : Math.round((cuts[index - 1].to - cuts[index - 1].at) * 90000);
  const shiftVideo = cutExpression(cuts, 'T', seconds, removedAt, removedAt);
  // A shared FFmpeg filter graph can end video early while audio keeps running.
  await writeFile(videoFilter,
    `select='${selectVideo}',settb=1/90000,setpts='PTS-(${shiftVideo})',pad=ceil(iw/2)*2:ceil(ih/2)*2`, { flag: 'wx' });
  await writeFile(audioFilter,
    `${alignedAudio(48000, media.duration)},asetnsamples=n=960:p=0,aselect='${selectAudio}',asetpts=N/SR/TB`, { flag: 'wx' });
  const args = [...inputFlags, '-xerror', '-loglevel', 'warning', '-stats_period', progress ? '1' : '15',
    ...(progress ? ['-progress', 'pipe:1', '-nostats'] : []), ...localInput, '-i', input,
    '-map', `0:${media.video.index}`, '-map', `0:${media.audio.index}`,
    '-/filter:v', videoFilter, '-/filter:a', audioFilter, '-fps_mode', 'vfr', '-enc_time_base:v', '1:90000'];
  const encoders = await encoderOrder(options.encoder, options.processingMode, runTool);
  return encodeVideo(encoders, media.video, output, async (codec, settings, init) => {
    if (progress) progress(0, codec);
    else console.log(`書き出し中 (${codec})`);
    await run('ffmpeg', [...init, ...args, '-c:v', codec, ...settings, '-c:a', 'aac', '-b:a', '192k',
      '-map_metadata', '-1', '-map_chapters', '-1', '-movflags', '+faststart', '-n', output], {
      onStdout: progress && (async (stream) => {
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
          const match = /^out_time_us=(\d+)$/.exec(line);
          if (match) progress(Number(match[1]) / (outputSeconds * 10000), codec);
        }
      }),
      onStderr: (chunk) => { if (process.stderr.isTTY) process.stderr.write(chunk); }
    });
    const rendered = await probeMedia(output);
    requireVideoEnd(rendered, outputSeconds);
    return rendered.displayedDuration;
  }, options.processingMode);
}

function numberOption(values, name, fallback, min, max) {
  const raw = values[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (raw?.trim() === '' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`--${name} は ${min}〜${max} の数値で指定してください。`);
  }
  return value;
}

async function makeRunDir(root, input) {
  await mkdir(root, { recursive: true });
  const name = parse(input).name.slice(0, 36).replace(/[. ]+$/, '') || 'video';
  for (let attempt = 1; ; attempt++) {
    const path = join(root, `${name}-cut-${attempt}`);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, detector: { type: 'string' },
    'noise-db': { type: 'string' }, 'min-silence': { type: 'string' }, keep: { type: 'string' },
    'speech-threshold': { type: 'string' }, 'output-dir': { type: 'string' },
    encoder: { type: 'string', default: 'auto' }, mode: { type: 'string', default: 'balanced' }, json: { type: 'boolean' }
  } });
  if (values.help || process.argv.length === 2) {
    console.log('使い方: node silence-cut.mjs [設定] "動画ファイルのパス"\n' +
      '  --detector volume|silero (初期値 volume)\n' +
      `  --encoder ${encoderChoices.join('|')} (初期値 auto、GPU が使えない場合は CPU)\n` +
      '  --mode quality|balanced|speed (初期値 balanced)\n' +
      '  --min-silence 秒 (3)  --keep 秒 (1)\n' +
      `  --noise-db dB (${defaultNoiseDb}、変更時は --noise-db=-35 の形式)\n` +
      '  --speech-threshold 確率 (0.35)  --output-dir 出力先');
    return;
  }
  if (positionals.length !== 1) throw new Error('動画ファイルを1本指定してください。');
  const detector = values.detector ?? 'volume';
  if (!encoderChoices.includes(values.encoder)) throw new Error(`--encoder は ${encoderChoices.join('、')} のいずれかを指定してください。`);
  if (!Object.hasOwn(processingModes, values.mode)) throw new Error('--mode は quality、balanced、speed のいずれかを指定してください。');
  if (!['volume', 'silero'].includes(detector)) throw new Error('--detector は volume または silero を指定してください。');
  if ((detector === 'volume' && values['speech-threshold'] !== undefined) ||
      (detector === 'silero' && values['noise-db'] !== undefined)) {
    throw new Error('--noise-db は volume 用、--speech-threshold は silero 用です。');
  }
  const options = {
    encoder: values.encoder, processingMode: values.mode,
    detector, noiseDb: numberOption(values, 'noise-db', defaultNoiseDb, -100, -1),
    minSilence: numberOption(values, 'min-silence', 3, 0.2, 600),
    keep: numberOption(values, 'keep', 1, 0.2, 600),
    speechThreshold: numberOption(values, 'speech-threshold', 0.35, 0.01, 0.99)
  };
  if (options.keep >= options.minSilence) throw new Error('--keep は --min-silence より短くしてください。');
  const requested = resolve(positionals[0]);
  const input = await realpath(requested).catch((error) => {
    if (error.code === 'ENOENT') throw new Error(`指定した動画ファイルが見つかりません。\n${requested}`);
    throw error;
  });
  if (!(await stat(input)).isFile()) throw new Error('動画ファイルを1本指定してください。');
  const media = await probeMedia(input);
  requireVideoEnd(media);
  const log = values.json ? console.error : console.log;
  log(`無言を検出中 (${detector})  ${basename(input)}  ${timecode(media.displayedDuration)}`);
  const detectStart = performance.now();
  const gaps = detector === 'silero'
    ? await findSpeechGaps((consume) => run('ffmpeg', [
      ...inputFlags, '-loglevel', 'error', ...localInput, '-i', input,
      '-filter_complex', `[0:${media.audio.index}]aformat=channel_layouts=mono,${alignedAudio(16000, media.duration)},` +
        'asplit[raw][bass];[bass]highpass=f=450,highpass=f=450,volume=6dB[filtered];' +
        '[raw][filtered]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR[signals]',
      '-map', '[signals]', '-f', 'f32le', 'pipe:1'
    ], { onStdout: consume }), join(projectDir, '.cache', 'silero_vad.onnx'), media.duration, options)
    : await findQuietGaps(input, media, options);
  const unconfirmedSpeech = gaps.length === 1 && gaps[0][0] <= 0.02 && gaps[0][1] >= media.duration - 0.02;
  const cuts = unconfirmedSpeech ? [] : planCuts(gaps, media, options);
  const detectMs = Math.round(performance.now() - detectStart);
  const root = values['output-dir'] ? resolve(values['output-dir']) : join(projectDir, 'silence-cut-output');
  const dir = await makeRunDir(root, input);
  const report = join(dir, 'compare.html');
  const output = join(dir, 'trimmed.mp4');
  const pendingOutput = join(dir, 'rendering.mp4');
  const filters = [join(dir, 'video-filter.txt'), join(dir, 'audio-filter.txt')];
  let outputDuration = media.displayedDuration;
  let encoder = null;
  let encodeMs = 0;
  try {
    if (cuts.length) {
      log(`${cuts.length}箇所を短縮中…`);
      const progress = values.json && ((percent, codec) => console.error(`ARCHIVE_RENDER ${codec} ${percent}`));
      const lastCut = cuts.at(-1);
      const outputSeconds = media.duration - (lastCut.to - lastCut.at);
      const encodeStart = performance.now();
      const rendered = await render(input, pendingOutput, filters, media, cuts, outputSeconds, options, progress);
      encodeMs = Math.round(performance.now() - encodeStart);
      encoder = rendered.encoder;
      outputDuration = rendered.duration;
      for (const filter of filters) await unlink(filter);
      await rename(pendingOutput, output);
    }
    await writeFile(report, buildReport({ input, hasOutput: cuts.length > 0, originalDuration: media.displayedDuration,
      outputDuration, cuts, options, unconfirmedSpeech, detectMs, encodeMs, encoder }), { flag: 'wx' });
  } catch (error) {
    await Promise.allSettled([report, output, pendingOutput, ...filters].map((path) => unlink(path)));
    await rmdir(dir).catch(() => {});
    throw error;
  }
  if (unconfirmedSpeech) log('音声の判定全体が無言だったため、変更を見送りました。');
  else if (cuts.length === 0) log('カット対象はありません。');
  log(`無言検出 ${detectMs / 1000}秒　` + (encoder ? `書き出し ${encodeMs / 1000}秒 (${encoder}・${processingModes[values.mode].label})` : '書き出しなし'));
  log(`${timecode(media.displayedDuration)} → ${timecode(outputDuration)}\n比較レポート  ${report}`);
  if (cuts.length) log(`短縮した動画  ${output}`);
  if (values.json) console.log(JSON.stringify({ report, media: cuts.length ? output : input, detectMs, encodeMs, encoder, processingMode: values.mode,
    originalDuration: media.displayedDuration, outputDuration, cuts: cuts.length, unconfirmedSpeech }));
}

main().catch((error) => {
  console.error(`エラー  ${error.message}`);
  process.exitCode = 1;
});
