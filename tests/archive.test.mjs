import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkArchives, cutMedia, postArchiveUrl, publicState, recentUploadRate, runScheduledSources, withProgress } from '../src/archive-run.mjs';
import { downloadArchive, inspectArchive, parseArchiveUrl } from '../src/archive-source.mjs';
import { AppError, editSettings, firstSourceId, hasApprovedScope, makeStore, matchesPreview, runTool, saveSourceDraft, scopeOf, sourceSettings, withSource } from '../src/app-store.mjs';
import { probeMedia, requireVideoEnd } from '../src/media-info.mjs';
import { encodeVideo, encoderOrder, hardwareBitrate, probeEncoders } from '../src/video-encoder.mjs';
import { listVods } from '../src/twitch.mjs';
import { connectYouTube, listYouTubeArchives, uploadVideo } from '../src/youtube.mjs';
import { parseYouTubeChannel } from '../src/youtube-channel.mjs';
import { cleanupPostedArchives } from '../src/archive-cleanup.mjs';

const video = (id, fields = {}) => ({ id, stream_id: `stream-${id}`, title: '雑談 その日', type: 'archive', viewable: 'public',
  created_at: new Date(Date.now() - 3600000).toISOString(), ...fields });
const destination = { id: 'destination', uploads: 'playlist' };
const session = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=mock';
const videoId = 'aBcDeF01234';
const cipher = async (mode, text) => mode === 'protect' ? Buffer.from(text).toString('base64') : Buffer.from(text, 'base64').toString();
const noBody = (status, headers) => new Response(null, { status, headers });
const mediaInfo = (videoEnd, audioEnd) => ({ code: 0, stdout: JSON.stringify({
  streams: [{ codec_type: 'video', duration: videoEnd }, { codec_type: 'audio', duration: audioEnd }],
  format: { duration: Math.max(videoEnd, audioEnd) }
}) });

async function scratch(t) {
  const path = await mkdtemp(join(tmpdir(), 'archive-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

const hd = { width: 1920, height: 1080, avg_frame_rate: '60000/1001', bit_rate: '9500000' };

test('startup measures completed CPU and GPU encodes and rechecks cached devices without rescoring', async () => {
  const attempts = [];
  let intel = 'Intel(R) Graphics';
  const run = async (tool, args, { onLine, signal }) => {
    if (args.includes('-lavfi')) return { code: 0, stdout: 'frame=120', stderr: 'SSIM Y:0.993 All:0.995 (23)' };
    const codec = args[args.indexOf('-c:v') + 1];
    const frames = args[args.indexOf('-frames:v') + 1];
    attempts.push([codec, frames]);
    assert.equal(tool, 'ffmpeg');
    assert.ok(signal && args.includes('testsrc2=s=1920x1080:r=60'));
    if (codec === 'h264_amf') return { code: 0, stdout: 'frame=0' };
    if (codec === 'h264_nvenc') onLine('[ GPU #0 - < NVIDIA Example > has Compute SM 9.0 ]');
    if (codec === 'h264_qsv') {
      assert.equal(args[args.indexOf('-pix_fmt') + 1], 'nv12');
      onLine(`Using device 8086:1234 (${intel}).`);
    }
    return { code: 0, stdout: `frame=1\ntotal_size=1\nframe=${frames}\ntotal_size=1000\nprogress=end`, stderr: 'bench: rtime=0.500s' };
  };
  const devices = await probeEncoders(run);
  assert.deepEqual(devices.map(d => d.device), ['NVIDIA Example', intel, 'CPU']);
  const measured = { ms: 500, bytes: 1000, ssim: 0.995 };
  for (const { samples } of devices) {
    assert.deepEqual(samples, { balanced: measured, quality: measured, speed: { ...measured, ssim: null } });
  }
  attempts.length = 0;
  assert.deepEqual(await probeEncoders(run, undefined, devices), devices);
  assert.deepEqual(attempts.filter(([codec]) => codec !== 'h264_amf').map(([, frames]) => frames), ['3', '3', '3']);
  intel = 'Intel replacement';
  attempts.length = 0;
  assert.equal((await probeEncoders(run, undefined, devices))[1].device, intel);
  assert.deepEqual(attempts.filter(([codec]) => codec === 'h264_qsv').map(([, frames]) => frames), ['3', '120', '120', '240']);
  assert.deepEqual(await probeEncoders(async () => { throw new Error('no driver'); }), []);
  assert.deepEqual(await probeEncoders(async () => ({ code: 1, stdout: 'frame=120' })), []);
});

test('automatic ranking accounts for quality, size, time and optional transfer history per mode', async () => {
  const candidate = (codec, sample) => ({ codec, samples: { quality: sample, balanced: sample, speed: sample } });
  const cpu = candidate('libx264', { ms: 600, bytes: 900, ssim: 0.992 });
  const gpu = candidate('h264_nvenc', { ms: 200, bytes: 1500, ssim: 0.99 });
  const detected = JSON.stringify([gpu, cpu]);
  const order = (mode, rate = 0) => encoderOrder('auto', mode, null, detected, rate);
  const cpuFirst = ['libx264', 'h264_nvenc'];
  const gpuFirst = ['h264_nvenc', 'libx264'];
  assert.deepEqual(await order('quality'), cpuFirst);
  assert.deepEqual(await order('balanced'), gpuFirst);
  assert.deepEqual(await order('speed'), gpuFirst);
  assert.deepEqual(await order('speed', 1), cpuFirst);
  assert.deepEqual(await order('balanced', 1), cpuFirst);
  assert.deepEqual(await order('speed', 50), gpuFirst);
  assert.deepEqual(await encoderOrder('h264_nvenc', 'quality', null, detected), gpuFirst);
  assert.deepEqual(await encoderOrder('cpu', 'speed', null, detected), ['libx264']);
  assert.deepEqual(await encoderOrder('h264_amf', 'speed', null, detected), ['libx264']);
  assert.deepEqual(await encoderOrder('auto', 'balanced', null, '[]'), ['libx264']);
  cpu.samples.speed.ms = 100;
  assert.deepEqual(await encoderOrder('auto', 'speed', null, JSON.stringify([gpu, cpu]), 0), cpuFirst);
  gpu.samples.quality.ssim = 0.999;
  assert.deepEqual(await encoderOrder('auto', 'quality', null, JSON.stringify([gpu, cpu]), 0), gpuFirst);
  gpu.samples.quality.ssim = null;
  assert.deepEqual(await encoderOrder('auto', 'balanced', null, JSON.stringify([gpu, cpu]), 0), cpuFirst);
});

test('only the five most recent completed transfers with measurements contribute to the median', () => {
  const jobs = [{ status: 'posted', postedAt: '2026-03-01' },
    { status: 'failed', postedAt: '2026-03-01', uploadBytes: 900, uploadMs: 2 },
    { status: 'posted', postedAt: '2026-03-02', uploadBytes: 900, uploadMs: 0 }];
  assert.equal(recentUploadRate(jobs), 0);
  for (const [day, rate] of [1, 20, 50, 10, 90, 30].entries()) {
    jobs.push({ status: 'posted', postedAt: `2026-02-0${day + 1}`, uploadBytes: rate * 1000, uploadMs: 1000 });
  }
  assert.equal(recentUploadRate(jobs.reverse()), 30);
  assert.equal(recentUploadRate(jobs.slice(0, 2)), 60);
});

test('an automatic CPU-first choice can retry on GPU without running CPU twice', async (t) => {
  const attempts = [];
  const output = join(await scratch(t), 'rendering.mp4');
  await assert.rejects(encodeVideo(['libx264', 'h264_amf'], hd, output, async codec => {
    attempts.push(codec);
    throw new Error(codec);
  }), /h264_amf/);
  assert.deepEqual(attempts, ['libx264', 'h264_amf']);
});

test('hardware retries follow the detected order and retain the processing mode on CPU fallback', async (t) => {
  const output = join(await scratch(t), 'rendering.mp4');
  for (const [mode, presets] of [['quality', ['quality', 'slow', 'p5', 'medium']],
    ['balanced', ['balanced', 'medium', 'p4', 'fast']], ['speed', ['speed', 'veryfast', 'p2', 'veryfast']]]) {
    const attempts = [];
    const result = await encodeVideo(['h264_amf', 'h264_qsv', 'h264_nvenc'], hd, output, async (codec, args) => {
      attempts.push([codec, args[1]]);
      if (codec !== 'libx264') throw new Error('busy');
      return 3;
    }, mode);
    assert.deepEqual(attempts.map(([codec]) => codec), ['h264_amf', 'h264_qsv', 'h264_nvenc', 'libx264']);
    assert.deepEqual(attempts.map(([, preset]) => preset), presets);
    assert.equal(result.encoder, 'libx264');
  }
});

test('Hardware encoding targets the video bitrate with a resolution and frame rate estimate for missing metadata', () => {
  assert.equal(hardwareBitrate(hd), 9500000);
  assert.equal(hardwareBitrate({ ...hd, bit_rate: '6000000' }), 6000000);
  assert.equal(hardwareBitrate({ ...hd, bit_rate: 'N/A', avg_frame_rate: '0/0' }), 4976640);
  assert.ok(hardwareBitrate({ ...hd, bit_rate: undefined, width: 1280, height: 720 }) < hardwareBitrate(hd));
});

test('automatic encoding removes failed output before one CPU retry and reports the successful encoder', async (t) => {
  const output = join(await scratch(t), 'rendering.mp4');
  const calls = [];
  const { encoder } = await encodeVideo(['h264_nvenc'], hd, output, async (name, args) => {
    calls.push([name, ...args]);
    await writeFile(output, name, { flag: 'wx' });
    if (name === 'h264_nvenc') throw new Error('NVENC failed');
  });
  assert.equal(encoder, 'libx264');
  assert.deepEqual(calls, [['h264_nvenc', '-preset', 'p4', '-b:v', '9500000', '-pix_fmt', 'yuv420p'], ['libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p']]);
  assert.equal(await readFile(output, 'utf8'), encoder);
  await assert.rejects(encodeVideo(['h264_nvenc'], hd, output, async name => {
    throw new Error(`${name}: No space left on device`);
  }), /h264_nvenc: No space/);
  await assert.rejects(encodeVideo([], hd, output, async name => {
    assert.equal(name, 'libx264');
    throw new Error('CPU failed');
  }), /CPU failed/);
});

test('a successful NVENC export finishes without running the CPU encoder', async (t) => {
  const output = join(await scratch(t), 'rendering.mp4');
  const result = await encodeVideo(['h264_nvenc'], hd, output, async (name) => {
    assert.equal(name, 'h264_nvenc');
    return 36.08;
  });
  assert.deepEqual(result, { encoder: 'h264_nvenc', duration: 36.08 });
});

test('cutMedia reports the actual encoder, times and unchanged media when no cut is necessary', async (t) => {
  const root = await scratch(t);
  const input = join(root, 'sample.mp4');
  const edit = (await makeStore(root).settings()).edit;
  for (const tool of ['ffmpeg', 'ffprobe']) {
    try { await runTool(tool, ['-version']); }
    catch (error) { if (error.code === 'ENOENT') return t.skip(`${tool} not installed`); throw error; }
  }
  const generated = await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x240:r=25:d=6',
    '-f', 'lavfi', '-i', 'sine=d=6', '-af', "volume=0:enable='between(t,1,5)'", '-c:v', 'libx264', '-c:a', 'aac', input]);
  assert.equal(generated.code, 0, generated.stderr);
  for (const encoder of ['cpu', 'auto']) {
    const phases = [];
    const result = await cutMedia(input, root, { ...edit, encoder, processingMode: 'speed' }, (_, phase) => phases.push(phase));
    assert.equal(result.cuts, 1);
    assert.ok(result.detectMs > 0 && result.encodeMs > 0);
    if (encoder === 'cpu') assert.deepEqual([...new Set(phases)], ['libx264']);
    assert.equal(result.processingMode, 'speed');
    assert.match(await readFile(result.report, 'utf8'), /高速/);
    assert.equal(phases.at(-1), result.encoder);
    assert.ok((await readFile(result.report, 'utf8')).includes(result.encoder));
    const { videoEnd, duration } = await probeMedia(result.media);
    assert.ok(Math.abs(videoEnd - duration) <= 0.04 && Math.abs(duration - 3) < 0.1);
  }
  const unchanged = await cutMedia(input, root, { ...edit, minSilence: 8 }, () => assert.fail('unexpected render'));
  assert.equal(unchanged.media, await realpath(input));
  assert.equal(unchanged.encoder, null);
  assert.equal(unchanged.encodeMs, 0);
  assert.ok(unchanged.detectMs > 0);
});

test('transfer time preserves earlier attempts and is saved even on failure', async () => {
  const job = { uploadMs: 5000 };
  let checkpoint;
  await assert.rejects(withProgress(job, async () => { checkpoint = job.uploadMs; }, async report => {
    await new Promise(resolve => setTimeout(resolve, 10));
    await report(50);
    throw new Error('offline');
  }, 'uploadMs'), /offline/);
  assert.ok(checkpoint > 5000 && job.uploadMs >= checkpoint);
  assert.equal(job.progress, null);
});

test('Twitch preview paginates and filters by time, title, type, visibility and active stream', async () => {
  const helix = async (endpoint, params) => {
    if (endpoint === 'users') return { data: [{ id: 'source' }] };
    if (endpoint === 'streams') return { data: [{ id: 'stream-21' }] };
    if (params.after) return { data: [video('30', { created_at: '2000-01-01T00:00:00Z' })], pagination: {} };
    return { data: [video('20'), video('21'), video('22', { viewable: 'private' }), video('23', { title: 'ゲーム' }),
      video('24', { type: 'highlight' }), video('25', { stream_id: null })], pagination: { cursor: 'next' } };
  };
  const result = await listVods(helix, { channel: 'source', keywords: '雑談、歌枠' }, new Date(Date.now() - 86400000).toISOString());
  assert.deepEqual(result.videos.map(({ id }) => id), ['20']);
  assert.equal(result.unverifiedCategories, 0);
});

test('category and title are alternatives and category lookups skip irrelevant or already verified VODs', async () => {
  const inspected = [];
  const helix = async (endpoint) => ({ data: endpoint === 'users' ? [{ id: 'source' }] : endpoint === 'streams' ? [{ id: 'stream-25' }] : [
    video('20', { title: '歌枠' }), video('21', { title: '今夜の配信' }), video('22', { title: 'ざつだんゲーム' }),
    video('23', { title: '猫の話' }), video('24', { title: 'カテゴリー未確認' }), video('25', { title: '配信中' }),
    video('26', { title: '投稿済み' })
  ] });
  const categoryCache = { 23: ['Just Chatting'] };
  const options = { categoryCache, skip: (id) => id === '26', async inspectCategories(id, channel) {
    assert.equal(channel, 'source');
    inspected.push(id);
    if (id === '24') throw new AppError('temporary failure');
    return id === '21' ? ['Just Chatting', 'Music'] : ['Just Chatting Extra'];
  } };
  const result = await listVods(helix, { channel: 'source', keywords: '歌枠', categories: '雑談' },
    new Date(Date.now() - 86400000).toISOString(), options);
  assert.deepEqual(result.videos.map(({ id, matchedBy }) => [id, matchedBy]), [['20', 'title'], ['21', 'category'], ['23', 'category']]);
  assert.deepEqual(inspected, ['21', '22', '24']);
  assert.deepEqual(categoryCache['21'], ['Just Chatting', 'Music']);
  assert.equal(result.unverifiedCategories, 1);
});

test('a category-only filter is valid and title-only approvals keep their existing scope key', () => {
  const legacy = { channel: 'source', keywords: '雑談', days: 1, time: '20:00' };
  const titleOnly = sourceSettings(legacy, legacy);
  assert.equal(scopeOf(titleOnly), JSON.stringify(['source', '雑談', 1]));
  const categoryOnly = sourceSettings({ ...legacy, keywords: '', categories: ' Just Chatting、 Music ' }, legacy);
  assert.equal(categoryOnly.categories, 'Just Chatting、Music');
  assert.notEqual(scopeOf(categoryOnly), scopeOf(titleOnly));
  assert.throws(() => sourceSettings({ ...legacy, keywords: '' }, legacy), /カテゴリーを入力/);
});

test('first check previews only, then retries from the edited file and never reposts the VOD ID', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.saveSettings({ channel: 'source', keywords: '', categories: 'Just Chatting', rights: false });
  const settings = await store.settings();
  assert.equal(Object.hasOwn(settings, 'rights'), false);
  const counts = { categories: 0, downloads: 0, edits: 0, uploads: 0 };
  const dependencies = {
    twitch: async () => async (endpoint) => ({ data: endpoint === 'users' ? [{ id: 'source' }] : endpoint === 'videos' ? [video('10', { title: '今夜の配信' })] : [] }),
    inspectCategories: async () => { counts.categories++; return ['Just Chatting']; },
    youtube: async () => ({ channel: destination }),
    validateMedia: async () => true,
    download: async (_job, root) => {
      counts.downloads++;
      const path = join(root, 'original.mp4');
      await writeFile(path, 'mock media');
      return path;
    },
    cut: async (_input, directory) => {
      counts.edits++;
      await mkdir(directory, { recursive: true });
      const media = join(directory, 'trimmed.mp4');
      await writeFile(media, 'edited media');
      return { media, cuts: 1, encoder: 'h264_nvenc', detectMs: 2000, encodeMs: 11000 };
    },
    upload: async () => {
      if (++counts.uploads === 1) throw new AppError('mock upload failure');
      return videoId;
    }
  };
  assert.deepEqual(await checkArchives(store, 'manual', dependencies), { preview: true });
  const { sourceStates, jobs } = await store.state();
  const { preview } = sourceStates[firstSourceId];
  assert.deepEqual(preview.videos.map(({ id }) => id), ['10']);
  assert.deepEqual(jobs, {});
  assert.deepEqual(counts, { categories: 1, downloads: 0, edits: 0, uploads: 0 });
  const [source] = settings.sources;
  await store.saveSettings(withSource(settings, { ...source, auto: true, scope: { key: scopeOf(source), cutoff: preview.cutoff } }));
  assert.deepEqual(await checkArchives(store, 'scheduled', dependencies), { posted: 0, failed: 1 });
  assert.equal((await store.state()).jobs['10'].error, 'mock upload failure');
  const failed = publicState(await store.state()).jobs[0];
  assert.ok(failed.downloadMs >= 0 && failed.uploadMs >= 0);
  assert.deepEqual(await checkArchives(store, 'manual', dependencies), { posted: 1, failed: 0 });
  assert.deepEqual(await checkArchives(store, 'scheduled', dependencies), { posted: 0, failed: 0 });
  assert.deepEqual(counts, { categories: 1, downloads: 1, edits: 1, uploads: 2 });
  const posted = publicState(await store.state()).jobs[0];
  assert.deepEqual(posted.edit, failed.edit);
  assert.equal(posted.edit.encoder, 'h264_nvenc');
  assert.equal(posted.downloadMs, failed.downloadMs);
  assert.ok(posted.uploadMs >= failed.uploadMs);
  assert.equal((await store.state()).jobs['10'].videoId, videoId);
  assert.equal(await readFile(join(store.root, 'original.mp4'), 'utf8'), 'mock media');
});

test('legacy scope, preview, run, edit settings and completed schedule slot are carried into the first source', async (t) => {
  const root = await scratch(t);
  const source = { channel: 'original', keywords: '雑談', categories: '', days: 1, time: '21:30', auto: true, autoSince: '2026-01-01T00:00:00Z' };
  const cutoff = '2026-02-22T00:00:00Z';
  const scope = { key: scopeOf(source), cutoff };
  const preview = { scope: scope.key, cutoff, checkedAt: '2026-02-23T00:00:00Z', videos: [] };
  const run = { stage: 'done', finishedAt: preview.checkedAt };
  const lastScheduledSlot = '2026-02-23T12:00:00.000Z';
  const settingsJson = JSON.stringify({ ...source, scope, edit: { noiseDb: -40 }, rights: false });
  await writeFile(join(root, 'settings.json'), settingsJson);
  await writeFile(join(root, 'state.json'), JSON.stringify({ jobs: {}, preview, run, lastScheduledSlot }));
  const store = makeStore(root, cipher);
  const settings = await store.settings();
  assert.deepEqual(settings.sources, [{ ...source, id: firstSourceId, platform: 'twitch', scope }]);
  assert.equal(settings.edit.noiseDb, -40);
  assert.equal(settings.edit.detector, 'volume');
  assert.equal(settings.edit.encoder, 'auto');
  assert.equal(settings.edit.processingMode, 'balanced');
  assert.throws(() => editSettings({ ...settings.edit, processingMode: 'unknown' }), /処理モード/);
  assert.throws(() => editSettings({ ...settings.edit, encoder: 'unknown' }), /エンコード方式/);
  assert.equal(await readFile(join(root, 'settings.json'), 'utf8'), settingsJson);
  const state = await store.state();
  assert.deepEqual(state.sourceStates[firstSourceId], { preview, run: { ...run, sourceId: firstSourceId }, lastScheduledSlot });
  const edited = saveSourceDraft(settings, { ...source, sourceId: firstSourceId, time: '22:10' }, new Date('2026-02-23T15:00:00Z'));
  assert.equal(edited.auto, true);
  assert.equal(edited.autoSince, '2026-02-23T15:00:00.000Z');
  assert.deepEqual(edited.scope, scope);
  const changed = saveSourceDraft(settings, { ...source, sourceId: firstSourceId, keywords: 'ゲーム' });
  assert.equal(changed.auto, false);
  assert.equal(changed.scope, null);
  const reverted = saveSourceDraft(withSource(settings, changed), { ...source, sourceId: firstSourceId });
  assert.equal(matchesPreview(reverted, preview), false);
});

const youtubeSourceId = 'UCabcdEFG_12345678901234';
const youtubeOtherId = 'UCabcdEFG_12345678900000';
const sourceVideoId = 'YTlive01234';

test('YouTube source accepts channel identifiers without changing IDs or accepting video URLs', () => {
  assert.deepEqual(parseYouTubeChannel('https://www.youtube.com/@配信ABC/streams?view=2'), {
    value: '@配信abc', query: { forHandle: '@配信abc' }
  });
  assert.deepEqual(parseYouTubeChannel(`youtube.com/channel/${youtubeSourceId}/videos`), {
    value: youtubeSourceId, query: { id: youtubeSourceId }
  });
  assert.deepEqual(parseYouTubeChannel('https://www.youtube.com/user/OldName'), {
    value: 'https://www.youtube.com/user/OldName', query: { forUsername: 'OldName' }
  });
  for (const input of ['https://example.com/@archive', `https://youtu.be/${sourceVideoId}`, 'https://www.youtube.com/@feed/%2fwatch']) {
    assert.equal(parseYouTubeChannel(input), null);
  }
  const original = { platform: 'twitch', channel: 'source', categories: 'Just Chatting', days: 1, time: '20:00' };
  const source = sourceSettings({ ...original, platform: 'youtube', channel: '@配信ABC', keywords: '' }, original);
  assert.equal(source.channel, '@配信abc');
  assert.equal(source.categories, '');
  assert.notEqual(scopeOf(source), scopeOf(original));
  assert.equal(hasApprovedScope({ ...source, scope: { key: scopeOf(source) } }), false);
});

test('YouTube discovery paginates and includes only matching public completed streams in range', async () => {
  const from = '2026-12-01T00:00:00Z';
  const live = { actualStartTime: '2026-12-02T12:00:00Z', actualEndTime: '2026-12-02T14:00:00Z' };
  const entry = (id, title = 'ゲーム配信') => ({ id, snippet: { title, channelId: youtubeSourceId, liveBroadcastContent: 'none' },
    status: { privacyStatus: 'public', uploadStatus: 'processed' }, liveStreamingDetails: live });
  const ids = ['PLAIN000001', 'UPCOMING001', 'ISLIVE00001', 'PRIVATE0001', 'OTHER000001', 'OLDLIVE0001', 'POSTED00001',
    'TITLE000001', 'PROCESS0001', 'UNLIST00001', sourceVideoId];
  const records = [
    { ...entry(ids[0]), liveStreamingDetails: undefined },
    { ...entry(ids[1]), liveStreamingDetails: { scheduledStartTime: '2026-12-03T00:00:00Z' } },
    { ...entry(ids[2]), liveStreamingDetails: { actualStartTime: live.actualStartTime } },
    { ...entry(ids[3]), status: { privacyStatus: 'private' } },
    { ...entry(ids[4]), snippet: { title: 'ゲーム配信', channelId: youtubeOtherId } },
    { ...entry(ids[5]), liveStreamingDetails: { ...live, actualStartTime: '2026-11-30T00:00:00Z' } },
    entry(ids[6]), entry(ids[7], '歌枠'),
    { ...entry(ids[8]), status: { privacyStatus: 'public', uploadStatus: 'uploaded' } },
    { ...entry(ids[9]), status: { privacyStatus: 'unlisted' } }, entry(sourceVideoId, 'ゲーム 配信')
  ];
  const pages = [];
  const client = { async get(href) {
    const { pathname, searchParams } = new URL(href);
    if (pathname.endsWith('/channels')) {
      assert.equal(searchParams.get('forHandle'), '@配信');
      return { items: [{ id: youtubeSourceId, snippet: { title: '取得元名' }, contentDetails: { relatedPlaylists: { uploads: 'playlist' } } }] };
    }
    if (pathname.endsWith('/playlistItems')) {
      const next = searchParams.has('pageToken');
      pages.push(next);
      return { ...(next ? {} : { nextPageToken: 'next' }), items: (next ? [sourceVideoId, ids[0]] : ids.slice(0, -1))
        .map(videoId => ({ contentDetails: { videoId } })) };
    }
    assert.ok(pathname.endsWith('/videos'));
    const batch = searchParams.get('id').split(',');
    assert.ok(!batch.includes(ids[6]));
    return { items: records.filter(record => batch.includes(record.id)) };
  } };
  const result = await listYouTubeArchives(client, { channel: '@配信', keywords: 'ゲーム' }, from, { skip: id => id === `youtube-${ids[6]}` });
  assert.deepEqual(pages, [false, true]);
  assert.equal(result.channelTitle, '取得元名');
  assert.deepEqual(result.videos.map(video => [video.id, video.createdAt, video.matchedBy]), [[`youtube-${sourceVideoId}`, live.actualStartTime, 'title']]);
});

test('YouTube automatic acquisition pins the approved channel and shares VOD history with URL posting', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  const settings = await store.settings();
  const source = saveSourceDraft(settings, { sourceId: 'new', platform: 'youtube', channel: '@given', keywords: '', days: 1, time: '21:00' });
  await store.saveSettings(withSource(settings, source));
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const started = new Date(Date.now() - 3600000).toISOString();
  const lookups = [];
  const uploads = [];
  const jobKey = `youtube-${sourceVideoId}`;
  const deps = { sourceId: source.id, twitch: () => assert.fail('YouTube must not require Twitch'),
    youtube: async () => ({ channel: destination, async get(href) {
      const { pathname, searchParams } = new URL(href);
      if (pathname.endsWith('/channels')) {
        lookups.push(searchParams.get('id') ?? searchParams.get('forHandle'));
        return { items: [{ id: youtubeSourceId, contentDetails: { relatedPlaylists: { uploads: 'uploads' } } }] };
      }
      if (pathname.endsWith('/playlistItems')) return { items: [{ contentDetails: { videoId: sourceVideoId } }] };
      return { items: [{ id: sourceVideoId, snippet: { title: '配信アーカイブ', channelId: youtubeSourceId }, status: { privacyStatus: 'public' },
        liveStreamingDetails: { actualStartTime: started, actualEndTime: new Date().toISOString() } }] };
    } }),
    download: async (job) => { assert.equal(job.channelId, youtubeSourceId); return join(store.root, 'download.mp4'); },
    cut: async () => ({ media: join(store.root, 'trimmed.mp4') }),
    upload: async (client, job) => { assert.equal(client.channel.id, destination.id); uploads.push(job.id); return videoId; }
  };
  assert.deepEqual(await checkArchives(store, 'manual', deps), { preview: true });
  const { preview } = (await store.state()).sourceStates[source.id];
  assert.equal(matchesPreview(source, preview), true);
  assert.equal(preview.videos[0].matchedBy, 'all');
  assert.deepEqual(uploads, []);

  const approved = { ...source, auto: true, scope: { key: preview.scope, cutoff: preview.cutoff, channelId: preview.channelId } };
  await store.saveSettings(withSource(await store.settings(), approved));
  assert.deepEqual(await checkArchives(store, 'manual', { ...deps, previewOnly: true }), { skipped: true });
  assert.deepEqual(uploads, []);
  assert.deepEqual(await checkArchives(store, 'scheduled', deps), { posted: 1, failed: 0 });
  assert.deepEqual(await checkArchives(store, 'manual', deps), { posted: 0, failed: 0 });
  await postArchiveUrl(store, { url: `https://youtu.be/${sourceVideoId}`, channelId: destination.id, edit: settings.edit }, {
    youtube: () => assert.fail('already posted by the automatic workflow')
  });
  assert.deepEqual(lookups, ['@given', youtubeSourceId, youtubeSourceId]);
  assert.deepEqual(uploads, [jobKey]);
  assert.equal(publicState(await store.state()).urlJob.id, jobKey);
});

test('a YouTube download verifies the immutable source channel ID before processing', async () => {
  const source = parseArchiveUrl(`https://youtu.be/${sourceVideoId}`);
  const run = async () => ({ code: 0, stdout: JSON.stringify({ id: sourceVideoId, uploader_id: '@name-can-change', channel_id: youtubeSourceId,
    live_status: 'was_live', is_live: false, availability: 'public' }) });
  assert.equal((await inspectArchive(source, youtubeSourceId, run)).channel_id, youtubeSourceId);
  await assert.rejects(inspectArchive(source, youtubeOtherId, run), /配信が終了し/);
});

test('two source previews stay independent and overlapping filters post a VOD once', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  const settings = await store.settings();
  const [original] = settings.sources;
  const first = { ...original, channel: 'source' };
  const second = saveSourceDraft(settings, { ...first, sourceId: 'new', keywords: '配信', time: '22:00' });
  await store.saveSettings(withSource(withSource(settings, first), second));
  let uploads = 0;
  const deps = {
    twitch: async () => async (endpoint) => ({ data: endpoint === 'users' ? [{ id: 'source' }] : endpoint === 'videos' ? [
      video('50', { title: '雑談配信' }), video('51', { title: '配信の記録' })] : [] }),
    youtube: async () => ({ channel: destination }),
    download: async () => join(store.root, 'original.mp4'),
    cut: async () => ({ media: join(store.root, 'trimmed.mp4') }),
    upload: async () => { uploads++; return videoId; }
  };
  for (const source of [first, second]) await checkArchives(store, 'manual', { ...deps, sourceId: source.id });
  const { sourceStates, jobs } = await store.state();
  assert.deepEqual(sourceStates[first.id].preview.videos.map((entry) => entry.id), ['50']);
  assert.deepEqual(sourceStates[second.id].preview.videos.map((entry) => entry.id), ['50', '51']);
  assert.deepEqual(jobs, {});
  const approved = await store.settings();
  await store.saveSettings({ ...approved, sources: [first, second].map((source) => ({ ...source,
    scope: { key: scopeOf(source), cutoff: sourceStates[source.id].preview.cutoff } })) });
  await checkArchives(store, 'manual', { ...deps, sourceId: first.id });
  await checkArchives(store, 'manual', { ...deps, sourceId: second.id });
  assert.equal(uploads, 2);
  assert.deepEqual(Object.keys((await store.state()).jobs), ['50', '51']);
});

test('a scheduled source that fails does not consume its slot or block a source whose time arrives during the run', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  const settings = await store.settings();
  const base = { ...settings.sources[0], channel: 'source', auto: true, autoSince: new Date(2026, 1, 21, 0, 0).toISOString() };
  const sources = [{ ...base, id: 'early', time: '19:00' }, { ...base, id: 'late', time: '20:00' }, { ...base, id: 'off', auto: false }];
  await store.saveSettings({ ...settings, sources });
  await store.saveState({ ...await store.state(), sourceStates: {
    late: { lastScheduledSlot: new Date(2026, 1, 21, 20, 0).toISOString() }
  } });
  let now = new Date(2026, 1, 22, 19, 1);
  const starts = [];
  const checks = { clock: () => now, async check(_store, mode, { sourceId }) {
    assert.equal(mode, 'scheduled');
    starts.push(sourceId);
    if (sourceId === 'early' && starts.length === 1) {
      now = new Date(2026, 1, 22, 20, 2);
      throw new AppError('offline');
    }
    return { posted: 1 };
  } };
  await assert.rejects(runScheduledSources(store, checks), /1件の取得設定/);
  assert.deepEqual(starts, ['early', 'late']);
  assert.equal((await store.state()).sourceStates.early?.lastScheduledSlot, undefined);
  assert.deepEqual(await runScheduledSources(store, checks), { posted: 1 });
  assert.deepEqual(await runScheduledSources(store, checks), { skipped: true });
  assert.deepEqual(starts, ['early', 'late', 'early']);
});

test('final upload response can be lost without starting a second upload', async (t) => {
  const path = join(await scratch(t), 'edit.mp4');
  await writeFile(path, Buffer.alloc(32));
  const job = { id: '123', title: '模擬配信', edit: { media: path } };
  let saved;
  let requests = 0;
  const persist = async () => { saved = structuredClone(job.upload); };
  const client = {
    channel: destination,
    async call(url, options) {
      switch (++requests) {
        case 1:
          assert.equal(options.method, 'POST');
          assert.equal(JSON.parse(options.body).status.privacyStatus, 'private');
          return noBody(200, { location: session });
        case 2:
          assert.equal(url, session);
          assert.equal(options.headers['Content-Range'], 'bytes 0-31/32');
          assert.equal(saved.mayHaveCompleted, true);
          assert.notEqual(saved.session, session);
          throw new AppError('connection lost');
        case 3:
          assert.equal(url, session);
          assert.equal(options.headers['Content-Range'], 'bytes */32');
          return Response.json({ id: videoId });
        default: assert.fail('extra request');
      }
    }
  };
  await assert.rejects(uploadVideo(client, job, cipher, persist), /connection lost/);
  const restartedJob = { ...job, upload: saved };
  assert.equal(await uploadVideo(client, restartedJob, cipher, persist), videoId);
  assert.equal(requests, 3);
});

test('upload progress starts at the byte position acknowledged by YouTube on resume', async (t) => {
  const media = join(await scratch(t), 'edit.mp4');
  await writeFile(media, Buffer.alloc(32));
  const job = { edit: { media }, upload: { channelId: destination.id, size: 32, session: await cipher('protect', session) } };
  const progress = [];
  const client = { channel: destination, async call(_url, { headers }) {
    if (headers['Content-Range'] === 'bytes */32') return noBody(308, { range: 'bytes=0-15' });
    assert.equal(headers['Content-Range'], 'bytes 16-31/32');
    return Response.json({ id: videoId });
  } };
  assert.equal(await uploadVideo(client, job, cipher, async () => {}, (value) => progress.push(value)), videoId);
  assert.deepEqual(progress, [50]);
});

test('an expired final upload stays blocked until the upload marker is visible', async () => {
  const job = { id: '123', title: '模擬配信', upload: { channelId: destination.id, size: 32,
    session: await cipher('protect', session), mayHaveCompleted: true } };
  let visible = false;
  const client = {
    channel: destination,
    async call(url, options) {
      assert.equal(url, session);
      assert.equal(options.headers['Content-Range'], 'bytes */32');
      return noBody(404);
    },
    async get() {
      return { items: visible ? [{ snippet: { description: '\nArchive-Uploader Twitch VOD 123', resourceId: { videoId } } }] : [] };
    }
  };
  const persist = () => assert.fail('an unknown final request must not start a new upload');
  await assert.rejects(uploadVideo(client, job, cipher, persist), /確認待ち/);
  visible = true;
  assert.equal(await uploadVideo(client, job, cipher, persist), videoId);
});

test('closing the Google page can be cancelled and a new authorization can start', { timeout: 3000 }, async () => {
  const existing = { client: { client_id: 'mock.apps.googleusercontent.com', client_secret: 'mock' } };
  const states = [];

  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const reason = new AppError('Cancelled from the Windows app');
    const connection = connectYouTube(null, existing, {
      signal: controller.signal,
      fetcher: () => assert.fail('a cancelled authorization must not request tokens'),
      openBrowser(url) {
        const query = new URL(url).searchParams;
        assert.match(query.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/oauth$/);
        states.push(query.get('state'));
        setImmediate(() => controller.abort(reason));
      }
    });
    await assert.rejects(connection, (error) => error === reason);
  }

  assert.notEqual(states[0], states[1]);
});

test('archive URLs select one canonical YouTube or Twitch video', () => {
  const youtube = { platform: 'youtube', id: videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
  for (const url of [` https://youtu.be/${videoId}?t=30 `, `https://youtube.com/live/${videoId}?si=share`,
    `https://m.youtube.com/watch?v=${videoId}&list=playlist`]) {
    assert.deepEqual(parseArchiveUrl(url), youtube);
  }
  assert.deepEqual(parseArchiveUrl('https://m.twitch.tv/videos/0123?t=1m'),
    { platform: 'twitch', id: '123', url: 'https://www.twitch.tv/videos/123' });
  for (const url of ['https://youtube.com/@channel/live', 'https://youtube.com/playlist?list=playlist',
    `https://youtube.com.invalid/watch?v=${videoId}`, `https://youtube.com@invalid.example/watch?v=${videoId}`,
    `file://youtube.com/watch?v=${videoId}`, 'https://clips.twitch.tv/clip']) {
    assert.throws(() => parseArchiveUrl(url), AppError);
  }
});

test('URL downloading checks archive metadata and reuses a complete download for either service', async (t) => {
  const root = await scratch(t);
  for (const [url, id] of [[`https://youtu.be/${videoId}`, `youtube-${videoId}`], ['https://www.twitch.tv/videos/123', '123']]) {
    const source = parseArchiveUrl(url);
    const job = { id, source };
    const metadata = { id: source.platform === 'twitch' ? 'v123' : videoId, title: 'アーカイブ', live_status: 'is_live', is_live: true };
    let downloads = 0;
    const save = () => assert.equal(job.title, metadata.title);
    const run = async (exe, args) => {
      if (exe === 'ffprobe') return mediaInfo(100, 101);
      assert.equal(exe, 'yt-dlp.exe');
      assert.deepEqual(args.slice(-2), ['--', source.url]);
      assert.ok(args.includes('--no-cookies-from-browser'));
      if (args.includes('--dump-single-json')) return { code: 0, stdout: JSON.stringify(metadata) };
      assert.ok(args.includes('--abort-on-unavailable-fragments'));
      downloads++;
      const path = join(args[args.indexOf('--paths') + 1], 'download.mp4');
      await writeFile(path, 'downloaded media');
      return { code: 0, stdout: path };
    };
    await assert.rejects(downloadArchive(job, root, save, run), /配信が終了/);
    Object.assign(metadata, { live_status: 'was_live', is_live: false });
    const path = await downloadArchive(job, root, save, run);
    assert.equal(await readFile(path, 'utf8'), 'downloaded media');
    assert.equal(await downloadArchive(job, root, save, run), path);
    await rename(path, join(root, 'media', id, 'download.mp4'));
    assert.equal(await downloadArchive(job, root, save, run), path);
    assert.equal(downloads, 1);
  }
});

test('a video that ends before its audio is rejected and reacquired without reusing download fragments', async (t) => {
  const root = await scratch(t);
  const id = '123';
  const directory = join(root, 'media', id);
  const original = join(directory, 'original.mp4');
  const downloaded = join(directory, 'download.mp4');
  const metadata = { id: 'v123', live_status: 'was_live', is_live: false };
  let downloads = 0;
  const run = async (exe, args) => {
    if (exe === 'ffprobe') {
      const file = await readFile(args.at(-1), 'utf8');
      return mediaInfo(file === 'complete' ? 90 : 20, 90);
    }
    if (args.includes('--dump-single-json')) return { code: 0, stdout: JSON.stringify(metadata) };
    assert.ok(args.includes('--abort-on-unavailable-fragments'));
    downloads++;
    assert.equal(args.includes('--force-overwrites'), downloads === 2);
    if (downloads === 2) {
      await assert.rejects(readFile(downloaded), { code: 'ENOENT' });
      return { code: 1, stderr: 'connection reset by peer' };
    }
    await writeFile(downloaded, downloads === 1 ? 'incomplete' : 'complete');
    return { code: 0, stdout: downloaded };
  };
  await assert.rejects(downloadArchive({ id }, root, null, run), /映像が途中で終わっている/);
  await assert.rejects(readFile(original), { code: 'ENOENT' });
  await assert.rejects(downloadArchive({ id }, root, null, run), /Twitchとの通信に失敗/);
  assert.equal(await downloadArchive({ id }, root, null, run), original);
  assert.equal(await readFile(original, 'utf8'), 'complete');
});

test('an export must reach the end of the planned edit even when both tracks stop early', async () => {
  const complete = await probeMedia('complete.mp4', async () => mediaInfo(89.9, 90));
  requireVideoEnd(complete, 90);
  const incomplete = await probeMedia('incomplete.mp4', async () => mediaInfo(20, 20));
  assert.throws(() => requireVideoEnd(incomplete, 90), /映像トラックが途中で終わっています/);
});

test('an interrupted YouTube download keeps its partial file and reports the cause without exposing the tool output', async (t) => {
  const root = await scratch(t);
  const source = parseArchiveUrl(`https://youtu.be/${videoId}`);
  const job = { id: `youtube-${source.id}`, source };
  const metadata = { id: source.id, live_status: 'was_live', is_live: false };
  const directory = join(root, 'media', job.id);
  await mkdir(directory, { recursive: true });
  const partial = join(directory, 'download.f399.mp4.part');
  await writeFile(partial, 'partial video');

  for (const [stderr, expected] of [
    ['ERROR: connection reset by peer', /YouTubeとの通信に失敗/],
    ['ERROR: HTTP Error 403: https://media.invalid/?signature=secret', /HTTP 403.*yt-dlpを最新版に更新/],
    ['ERROR: [Errno 28] No space left on device', /空き容量がありません/],
    ['ERROR: unexpected problem', /ダウンロードが途中で止まりました/]
  ]) {
    await assert.rejects(downloadArchive(job, root, null, async (_exe, args) => {
      if (args.includes('--dump-single-json')) return { code: 0, stdout: JSON.stringify(metadata) };
      assert.ok(args.includes('http:exp=1:8'));
      assert.ok(args.includes('fragment:exp=1:8'));
      return { code: 1, stderr };
    }), (error) => expected.test(error.message) && !error.message.includes('signature=secret'));
    assert.equal(await readFile(partial, 'utf8'), 'partial video');
  }
});

test('URL posting uses the chosen settings and channel, and resumes without a second upload', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const input = { url: `https://youtu.be/${videoId}?t=15`, channelId: destination.id,
    edit: { ...(await store.settings()).edit, minSilence: 8, encoder: 'cpu', processingMode: 'quality' } };
  let downloads = 0;
  let cuts = 0;
  let requests = 0;
  const client = { channel: destination, async call(url, options) {
    requests++;
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.status.privacyStatus, 'private');
      assert.equal(body.snippet.description, `https://www.youtube.com/watch?v=${videoId}\n\nArchive-Uploader YouTube Archive ${videoId}`);
      return noBody(200, { location: session });
    }
    assert.equal(url, session);
    if (options.headers['Content-Range'] === 'bytes */32') return Response.json({ id: 'TestVid0123' });
    throw new AppError('connection lost');
  } };
  const dependencies = { youtube: async () => client,
    download: async (job) => {
      downloads++;
      assert.equal(job.source.id, videoId);
      const path = join(store.root, 'original.mp4');
      await writeFile(path, 'mock media');
      return path;
    },
    cut: async (_original, directory, edit) => {
      cuts++;
      assert.equal(edit.minSilence, 8);
      assert.equal(edit.encoder, 'cpu');
      assert.equal(edit.processingMode, 'quality');
      await mkdir(directory, { recursive: true });
      const media = join(directory, 'trimmed.mp4');
      await writeFile(media, Buffer.alloc(32));
      return { media };
    }
  };
  await assert.rejects(postArchiveUrl(store, { ...input, channelId: 'previous' }, dependencies), /投稿先が変更/);
  await postArchiveUrl(store, input, dependencies);
  assert.equal(publicState(await store.state()).urlJob.error, 'connection lost');
  const resumed = { ...input, url: `https://www.youtube.com/live/${videoId}` };
  await postArchiveUrl(store, resumed, dependencies);
  await postArchiveUrl(store, input, dependencies);
  const state = publicState(await store.state());
  assert.equal(state.urlJob.videoId, 'TestVid0123');
  assert.equal((await store.state()).jobs[`youtube-${videoId}`].uploadBytes, 32);
  assert.ok(state.urlJob.downloadMs >= 0 && state.urlJob.uploadMs >= 0);
  assert.deepEqual(state.jobs, []);
  assert.equal(state.run, null);
  assert.deepEqual([downloads, cuts, requests], [1, 1, 3]);
});

test('a pending job with a truncated saved edit is rendered again before upload', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const input = { url: `https://youtu.be/${videoId}`, channelId: destination.id, edit: (await store.settings()).edit };
  const state = await store.state();
  const id = `youtube-${videoId}`;
  const original = join(store.root, 'original.mp4');
  const oldEdit = join(store.root, 'incomplete.mp4');
  await writeFile(original, 'original media');
  await writeFile(oldEdit, 'incomplete media');
  state.jobs[id] = { id, original, edit: { media: oldEdit } };
  state.jobs['123'] = { id: '123', status: 'posted', postedAt: '2026-01-01', updatedAt: '2026-01-01',
    uploadBytes: 900000, uploadMs: 1000 };
  await store.saveState(state);

  const media = join(store.root, 'complete.mp4');
  await postArchiveUrl(store, input, {
    youtube: async () => ({ channel: destination }),
    validateMedia: async (path) => path === original,
    cut: async (path, _directory, _edit, _progress, rate) => {
      assert.equal(path, original);
      assert.equal(rate, 900);
      return { media };
    },
    upload: async (_client, job) => { assert.equal(job.edit.media, media); return videoId; }
  });
  assert.equal((await store.state()).jobs[id].videoId, videoId);
  assert.equal(publicState(await store.state()).uploadRate, 900);
});

test('manually submitting an already posted Twitch archive reuses the scheduled result', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const state = await store.state();
  const createdAt = new Date().toISOString();
  state.jobs['123'] = { id: '123', channel: 'source', title: '投稿済みのTwitch配信', createdAt, updatedAt: createdAt,
    status: 'posted', videoId };
  await store.saveState(state);
  await postArchiveUrl(store, { url: 'https://twitch.tv/videos/123?t=2m', channelId: destination.id,
    edit: (await store.settings()).edit }, { youtube: () => assert.fail('posted VOD should require no new upload') });
  const { jobs, urlJob } = publicState(await store.state());
  assert.equal(jobs.length, 1);
  assert.equal(urlJob.videoId, videoId);
  assert.equal(urlJob.source.url, 'https://www.twitch.tv/videos/123');
});

test('only confirmed YouTube posts release managed local videos and retain their posting history', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const id = `youtube-${videoId}`;
  const archive = join(store.root, 'media', id);
  const editFolder = join(archive, 'edits', 'original-cut-1');
  const media = join(editFolder, 'trimmed.mp4');
  const original = join(archive, 'original.mp4');
  const report = join(editFolder, 'compare.html');
  const userFile = join(store.root, 'user-original.mp4');
  await mkdir(editFolder, { recursive: true });
  await Promise.all([writeFile(original, 'source'), writeFile(media, 'edited'), writeFile(userFile, 'user file'),
    writeFile(report, '<h1>Saved cuts</h1><div class="players"><video></video></div>')]);
  const state = await store.state();
  const postedAt = new Date().toISOString();
  state.jobs[id] = { id, title: 'Archived stream', status: 'posted', postedAt, updatedAt: postedAt, videoId, original,
    downloadMs: 1500, uploadMs: 3000, edit: { media, report, encoder: 'libx264', detectMs: 70, encodeMs: 900 } };
  state.jobs['123'] = { id: '123', status: 'posted', updatedAt: postedAt, videoId, original: userFile, edit: { media: userFile } };
  state.urlJobId = id;
  await store.saveState(state);
  let uploadStatus = 'uploaded';
  let owner = destination.id;
  let queryError = new AppError('ネット接続を確認してください。');
  const dependencies = { connect: async () => ({ channel: destination, get: async (url) => {
    assert.equal(new URL(url).searchParams.get('id'), videoId);
    if (queryError) throw queryError;
    return { items: [{ id: videoId, snippet: { channelId: owner }, status: { uploadStatus } }] };
  } }) };
  await cleanupPostedArchives(store, dependencies);
  assert.match(publicState(await store.state()).urlJob.cleanupError, /処理完了を確認できず.*ネット接続を確認/);
  assert.equal(await readFile(original, 'utf8'), 'source');
  queryError = undefined;
  await cleanupPostedArchives(store, dependencies);
  assert.equal(publicState(await store.state()).urlJob.cleanupError, undefined);
  assert.equal(await readFile(original, 'utf8'), 'source');
  uploadStatus = 'processed';
  owner = 'different';
  await cleanupPostedArchives(store, dependencies);
  assert.equal(await readFile(media, 'utf8'), 'edited');
  owner = destination.id;
  await cleanupPostedArchives(store, dependencies);
  await cleanupPostedArchives(store, dependencies);
  const saved = (await store.state()).jobs[id];
  assert.equal(saved.videoId, videoId);
  assert.equal(saved.postedAt, postedAt);
  assert.deepEqual(saved.edit, { ...state.jobs[id].edit, media: null });
  assert.equal(saved.downloadMs, 1500);
  assert.equal(saved.uploadMs, 3000);
  assert.ok(saved.mediaRemovedAt);
  await assert.rejects(readFile(original), { code: 'ENOENT' });
  await assert.rejects(readFile(media), { code: 'ENOENT' });
  assert.equal(await readFile(userFile, 'utf8'), 'user file');
  assert.equal(await readFile(report, 'utf8'), '<h1>Saved cuts</h1>');
});

test('cleanup reports YouTube rejection and failed local cleanup with different recovery steps', async (t) => {
  const store = makeStore(await scratch(t), cipher);
  await store.setAccount('youtube', { channel: destination }, { refreshToken: 'mock' });
  const rejectedPath = join(store.root, 'media', '123', 'original.mp4');
  const blockedPath = join(store.root, 'media', '124', 'original.mp4');
  await mkdir(join(store.root, 'media', '123'), { recursive: true });
  await writeFile(rejectedPath, 'rejected upload');
  await mkdir(blockedPath, { recursive: true });
  const state = await store.state();
  const updatedAt = new Date().toISOString();
  state.jobs['123'] = { id: '123', title: 'Rejected upload', status: 'posted', updatedAt, videoId, original: rejectedPath };
  state.jobs['124'] = { id: '124', title: 'Blocked cleanup', status: 'posted', updatedAt, videoId: 'CleanVid001', original: blockedPath };
  await store.saveState(state);
  await cleanupPostedArchives(store, { connect: async () => ({}), statuses: async () => new Map([[videoId, 'rejected'], ['CleanVid001', 'processed']]) });
  const jobs = publicState(await store.state()).jobs;
  const rejected = jobs.find((job) => job.id === '123');
  const blocked = jobs.find((job) => job.id === '124');
  assert.equal(rejected.processingFailed, true);
  assert.match(rejected.cleanupError, /PC側の動画は残しています。YouTube Studioで/);
  assert.equal(await readFile(rejectedPath, 'utf8'), 'rejected upload');
  assert.equal(blocked.mediaRemovedAt, undefined);
  assert.match(blocked.cleanupError, /投稿は完了.*次の確認時に再試行/);
});
