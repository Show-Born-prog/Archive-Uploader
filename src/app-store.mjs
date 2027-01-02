import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYouTubeChannel, youtubeChannelId } from './youtube-channel.mjs';
import { encoderChoices, processingModes } from './video-encoder.mjs';

export const project = fileURLToPath(new URL('../', import.meta.url));
export const windowsPowerShell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const defaultEdit = { detector: 'volume', noiseDb: -30, minSilence: 3, keep: 1, speechThreshold: 0.35,
  encoder: 'auto', processingMode: 'balanced' };
export const defaultSource = { platform: 'twitch', channel: '', keywords: '雑談', categories: '', days: 1, time: '20:00', auto: false, autoSince: null, scope: null };
export const firstSourceId = 'legacy';

function sourceDefaults(id, value) {
  return { ...defaultSource, ...value, id };
}

function normalizeSettings(raw) {
  const { edit, sources, rights: _legacyRights, channel, keywords, categories, days, time, auto, autoSince, scope, ...other } = raw;
  const legacyValues = Object.fromEntries(Object.entries({ channel, keywords, categories, days, time, auto, autoSince, scope })
    .filter(([, value]) => value !== undefined));
  return { ...other, edit: { ...defaultEdit, ...edit }, sources: Array.isArray(sources)
    ? sources.map(source => sourceDefaults(source.id, source)) : [sourceDefaults(firstSourceId, legacyValues)] };
}

function normalizeState(raw) {
  const { preview, lastScheduledSlot, ...state } = raw;
  if (!state.sourceStates) {
    state.sourceStates = { [firstSourceId]: { run: state.run, preview, lastScheduledSlot } };
    if (state.run) state.run.sourceId = firstSourceId;
  }
  return state;
}

export class AppError extends Error {}

export function messageFor(error) {
  return error instanceof AppError ? error.message : '処理を完了できませんでした。空き容量と保存先へのアクセスを確認して、もう一度お試しください。';
}

export function runTool(executable, args, { input, env, signal, onLine } = {}) {
  return new Promise((accept, reject) => {
    signal?.throwIfAborted();
    const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env, signal });
    let stdout = '';
    let stderr = '';
    const collect = (save) => {
      let pending = '';
      return (chunk) => {
        save(chunk);
        if (!onLine) return;
        const lines = (pending + chunk).split(/[\r\n]/);
        pending = lines.pop().slice(-4096);
        for (const line of lines) if (line) onLine(line);
      };
    };
    child.stdout.setEncoding('utf8').on('data', collect((chunk) => { stdout += chunk; }));
    child.stderr.setEncoding('utf8').on('data', collect((chunk) => { stderr = (stderr + chunk).slice(-4000); }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.once('error', (error) => {
      if (signal?.aborted) return reject(signal.reason);
      const message = error.code === 'ENOENT' ? `${executable} が見つかりません。接続タブの「動作環境を確認」を使ってください。` : '外部ツールを起動できませんでした。';
      reject(Object.assign(new AppError(message), { code: error.code }));
    });
    child.once('close', (code) => accept({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

export async function protect(mode, text) {
  const data = mode === 'protect' ? Buffer.from(text, 'utf8').toString('base64') : text;
  const result = await runTool(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', join(project, 'src', 'app-protect.ps1'), mode], { input: data });
  if (result.code !== 0 || !result.stdout) throw new AppError('認証情報を開けませんでした。保存したWindowsユーザーで接続し直してください。');
  return mode === 'protect' ? result.stdout : Buffer.from(result.stdout, 'base64').toString('utf8');
}

export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export async function replaceFile(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { await file.writeFile(content); await file.sync(); }
    finally { await file.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, path); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        await new Promise((done) => setTimeout(done, 35 * (attempt + 1)));
      }
    }
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export function makeStore(directory, cipher = protect) {
  const root = resolve(directory);
  const read = (name, fallback) => readJson(join(root, name), fallback);
  const write = async (name, value) => {
    await mkdir(root, { recursive: true });
    await replaceFile(join(root, name), JSON.stringify(value, null, 2));
  };
  return {
    root, cipher,
    settings: async () => normalizeSettings(await read('settings.json', {})),
    saveSettings: (settings) => write('settings.json', normalizeSettings(settings)),
    state: async () => normalizeState(await read('state.json', { jobs: {}, run: null, trial: null })),
    saveState: (state) => write('state.json', state),
    account: (name) => read(`${name}.json`, null),
    async secret(name) {
      const record = await read(`${name}.json`, null);
      return record?.secret ? JSON.parse(await cipher('unprotect', record.secret)) : null;
    },
    async setAccount(name, publicInfo, secret) {
      return write(`${name}.json`, secret ? { ...publicInfo, secret: await cipher('protect', JSON.stringify(secret)) } : null);
    }
  };
}

function range(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new AppError(`${label}は ${min}〜${max} の数値で指定してください。`);
  }
  return value;
}

export function editSettings(input) {
  if (!['volume', 'silero'].includes(input?.detector)) throw new AppError('検出方法を選択してください。');
  const encoder = input.encoder ?? defaultEdit.encoder;
  if (!encoderChoices.includes(encoder)) throw new AppError('エンコード方式を選択してください。');
  const processingMode = input.processingMode ?? defaultEdit.processingMode;
  if (typeof processingMode !== 'string' || !Object.hasOwn(processingModes, processingMode)) throw new AppError('処理モードを選択してください。');
  const minSilence = range(input.minSilence, 0.2, 600, '短縮する無言の長さ');
  const keep = range(input.keep, 0.2, 600, '残す長さ');
  if (keep >= minSilence) throw new AppError('残す長さは、短縮する無言の長さより短くしてください。');
  return { detector: input.detector, encoder, processingMode, minSilence, keep, noiseDb: range(input.noiseDb, -100, -1, '音量しきい値'),
    speechThreshold: range(input.speechThreshold, 0.01, 0.99, '発話しきい値') };
}

export function sourceSettings(input, previous) {
  const platform = input.platform ?? previous.platform ?? 'twitch';
  if (!['twitch', 'youtube'].includes(platform)) throw new AppError('取得元を選択してください。');
  let channel = String(input.channel ?? '').trim();
  if (platform === 'youtube' && channel) {
    const address = parseYouTubeChannel(channel);
    if (!address) throw new AppError('YouTubeのチャンネルURL、@ハンドル、またはチャンネルIDを入力してください。');
    channel = address.value;
  } else if (platform === 'twitch') {
    channel = channel.toLowerCase();
    if (channel && !/^[a-z0-9_]{1,25}$/.test(channel)) throw new AppError('Twitchのチャンネル名を半角英数字と「_」で入力してください。');
  }
  const keywords = splitFilter(input.keywords).join('、');
  const categories = platform === 'twitch' ? splitFilter(input.categories ?? previous.categories).join('、') : '';
  if (platform === 'twitch' && !keywords && !categories) throw new AppError('タイトルのキーワードかTwitchカテゴリーを入力してください。');
  if (keywords.length > 500 || categories.length > 500) throw new AppError('キーワードとカテゴリーは、それぞれ500文字以内で入力してください。');
  const days = range(input.days, 0, 30, '初回にさかのぼる日数');
  if (!Number.isInteger(days)) throw new AppError('初回にさかのぼる日数は整数で指定してください。');
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new AppError('実行時刻を指定してください。');
  return { ...previous, platform, channel, keywords, categories, days, time: input.time };
}

export const splitFilter = (value) => String(value ?? '').split(/[,、\n]/).map((word) => word.trim()).filter(Boolean);
export const scopeOf = ({ platform, channel, keywords, days, categories }) => JSON.stringify(platform === 'youtube'
  ? ['youtube', channel, keywords, days] : categories ? [channel, keywords, days, categories] : [channel, keywords, days]);
export const hasApprovedScope = (source) => source.scope?.key === scopeOf(source) &&
  (source.platform !== 'youtube' || youtubeChannelId.test(source.scope.channelId ?? ''));
export const matchesPreview = (source, preview) => Boolean(preview && preview.scope === scopeOf(source) &&
  (source.platform !== 'youtube' || youtubeChannelId.test(preview.channelId ?? '')) &&
  (preview.revision ?? null) === (source.scopeRevision ?? null));

export function findSource(settings, id = settings.sources[0]?.id) {
  const source = settings.sources.find((item) => item.id === id);
  if (!source) throw new AppError('取得設定が見つかりません。設定を選び直してください。');
  return source;
}

export function saveSourceDraft(settings, input, now = new Date()) {
  const creating = input.sourceId === 'new';
  const previous = creating ? sourceDefaults(randomUUID()) : findSource(settings, input.sourceId);
  const next = sourceSettings(input, previous);
  if ((creating || next.platform === 'youtube') && !next.channel) throw new AppError('取得元のチャンネルを入力してください。');
  if (scopeOf(next) !== scopeOf(previous)) {
    Object.assign(next, { scope: null, auto: false, autoSince: null, scopeRevision: randomUUID() });
  } else if (next.auto && next.time !== previous.time) {
    next.autoSince = now.toISOString();
  }
  return next;
}

export function withSource(settings, source) {
  const sources = settings.sources.some((item) => item.id === source.id)
    ? settings.sources.map((item) => item.id === source.id ? source : item) : [...settings.sources, source];
  return { ...settings, sources };
}

export const vodUrl = (id) => `https://www.twitch.tv/videos/${id}`;
