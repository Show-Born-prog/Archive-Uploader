import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { open, readFile } from 'node:fs/promises';
import { AppError, runTool, vodUrl, windowsPowerShell } from './app-store.mjs';
import { archiveKey, youtubeSource } from './archive-source.mjs';
import { request, vodFilter } from './twitch.mjs';
import { parseYouTubeChannel, youtubeChannelId } from './youtube-channel.mjs';

const tokenUrl = 'https://oauth2.googleapis.com/token';
const apiUrl = 'https://www.googleapis.com/youtube/v3/';
const scopes = ['youtube.upload', 'youtube.readonly'].map((name) => `https://www.googleapis.com/auth/${name}`);
const chunkSize = 8 * 1024 * 1024;
const videoId = (id) => typeof id === 'string' && /^[\w-]{11}$/.test(id);
const sessionUrl = (value) => typeof value === 'string' && /^https:\/\/(?:www|youtubeupload)\.googleapis\.com\/upload\/youtube\/v3\/videos\?[^#\s]+$/.test(value);

async function tokenRequest(fields, fetcher, signal) {
  const response = await request(fetcher, 'Google', tokenUrl, { method: 'POST', body: new URLSearchParams(fields), signal });
  const result = await response.json().catch(() => ({}));
  signal?.throwIfAborted();
  if (!response.ok || !result.access_token) {
    if (result.error === 'invalid_grant') throw new AppError('Googleの認証が期限切れか取り消されました。「接続」タブでYouTubeに再接続してください。');
    throw new AppError(`Googleの認証に失敗しました (${response.status})。OAuthクライアントと承認画面の設定を確認してください。`);
  }
  return result;
}

async function loadClient(path) {
  const data = await readFile(path, 'utf8').then((text) => JSON.parse(text.replace(/^\uFEFF/, ''))).catch(() => null);
  const client = data?.installed;
  if (!client || typeof client.client_id !== 'string' || !client.client_id.endsWith('.apps.googleusercontent.com') ||
      typeof client.client_secret !== 'string' || !client.client_secret) {
    throw new AppError('Google Cloudで作成した「デスクトップ アプリ」のOAuthクライアントJSONを選んでください。');
  }
  return { client_id: client.client_id, client_secret: client.client_secret };
}

async function openGoogleAuthorization(url, signal) {
  const command = await runTool(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command',
    'Start-Process -FilePath $env:ARCHIVE_UPLOADER_GOOGLE_URL -ErrorAction Stop'], {
    env: { ...process.env, ARCHIVE_UPLOADER_GOOGLE_URL: url }, signal
  });
  if (command.code !== 0) throw new AppError('Googleの承認画面を開けませんでした。既定のブラウザーを確認してください。');
}

async function getAuthorization(clientId, signal, openBrowser) {
  const state = randomBytes(32).toString('base64url');
  const verifier = randomBytes(64).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let finish;
  const callback = new Promise((done) => { finish = done; });
  const server = createServer((incoming, response) => {
    let url;
    try { url = new URL(incoming.url ?? '/', 'http://127.0.0.1'); } catch { }
    if (incoming.method !== 'GET' || url?.pathname !== '/oauth' || url.searchParams.get('state') !== state) {
      response.writeHead(404).end();
      return;
    }
    const code = url.searchParams.get('code');
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
    response.end(code ? 'Googleの承認を受け取りました。Archive-Uploader に戻って投稿先を確認してください。' : 'Googleの承認がキャンセルされました。', () => finish(code));
  });
  let timer;
  const stopWaiting = () => finish(null);
  signal?.addEventListener('abort', stopWaiting, { once: true });
  try {
    signal?.throwIfAborted();
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
    signal?.throwIfAborted();
    const redirectUri = `http://127.0.0.1:${server.address().port}/oauth`;
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: scopes.join(' '), access_type: 'offline', prompt: 'select_account consent', state,
      code_challenge: challenge, code_challenge_method: 'S256' });
    await openBrowser(`https://accounts.google.com/o/oauth2/v2/auth?${query}`, signal);
    timer = setTimeout(stopWaiting, 5 * 60 * 1000);
    const code = await callback;
    signal?.throwIfAborted();
    if (!code) throw new AppError('Googleの承認が完了しませんでした。YouTube接続からやり直してください。');
    return { code, code_verifier: verifier, redirect_uri: redirectUri };
  } finally {
    signal?.removeEventListener('abort', stopWaiting);
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

async function channelInfo(get) {
  const query = new URLSearchParams({ part: 'snippet,contentDetails', mine: 'true', maxResults: '2' });
  const { items } = await get(`${apiUrl}channels?${query}`);
  if (items?.length !== 1 || !items[0].contentDetails?.relatedPlaylists?.uploads) {
    throw new AppError('投稿先のYouTubeチャンネルを特定できません。投稿するチャンネルのGoogleアカウントを選んでください。');
  }
  const [item] = items;
  return { id: item.id, title: item.snippet.title, uploads: item.contentDetails.relatedPlaylists.uploads };
}

function googleResponseError(response, operation) {
  if (response.status === 401) return new AppError('Googleの認証を確認できませんでした。「接続」タブでYouTubeに再接続してください。');
  return new AppError(`YouTubeで${operation}ができませんでした (${response.status})。Google CloudのAPI設定、利用上限、YouTube Studioを確認してください。`);
}

export async function connectYouTube(path, existing, { signal, fetcher = fetch, openBrowser = openGoogleAuthorization } = {}) {
  const client = path ? await loadClient(path) : existing?.client;
  signal?.throwIfAborted();
  if (!client) throw new AppError('デスクトップ アプリ用のOAuthクライアントJSONを選んでください。');
  const authorization = await getAuthorization(client.client_id, signal, openBrowser);
  const tokens = await tokenRequest({ ...client, ...authorization, grant_type: 'authorization_code' }, fetcher, signal);
  if (!tokens.refresh_token || !scopes.every((scope) => tokens.scope?.split(/\s+/).includes(scope))) {
    throw new AppError('定期実行に必要なYouTubeのアクセス許可が得られませんでした。承認画面で両方の権限を許可してください。');
  }
  const channel = await channelInfo(async (url) => {
    const response = await request(fetcher, 'YouTube', url, { headers: { Authorization: `Bearer ${tokens.access_token}` }, signal });
    if (!response.ok) throw googleResponseError(response, 'チャンネルの確認');
    return response.json();
  });
  return { channel, secret: { client, refreshToken: tokens.refresh_token },
    expiresAt: tokens.refresh_token_expires_in ? new Date(Date.now() + Number(tokens.refresh_token_expires_in) * 1000).toISOString() : null };
}

export async function youtubeClient(account, credentials, fetcher = fetch) {
  if (!account?.channel?.id || !credentials) throw new AppError('「接続」タブでYouTubeに接続し、投稿先チャンネルを確定してください。');
  let token;
  let expiresAt = 0;
  async function getToken() {
    if (Date.now() + 60000 >= expiresAt) {
      const refreshed = await tokenRequest({ ...credentials.client, refresh_token: credentials.refreshToken, grant_type: 'refresh_token' }, fetcher);
      token = refreshed.access_token;
      expiresAt = Date.now() + Number(refreshed.expires_in ?? 3600) * 1000;
    }
    return token;
  }
  async function call(url, options, timeout) {
    for (let attempt = 0; ; attempt++) {
      const response = await request(fetcher, 'YouTube', url, { ...options,
        headers: { ...options?.headers, Authorization: `Bearer ${await getToken()}` } }, timeout);
      if (response.status !== 401 || attempt) return response;
      await response.body?.cancel();
      expiresAt = 0;
    }
  }
  async function get(url, operation = '投稿先の確認') {
    const response = await call(url);
    if (!response.ok) throw googleResponseError(response, operation);
    return response.json();
  }
  const channel = await channelInfo(get);
  if (channel.id !== account.channel.id) throw new AppError('接続中のYouTubeチャンネルが保存した投稿先と一致しません。再接続してください。');
  return { call, get, channel };
}

export async function listYouTubeArchives(client, settings, cutoff, { skip = () => false } = {}) {
  // Once approved, a channel's immutable ID remains the source even if its handle changes hands.
  const address = parseYouTubeChannel(settings.scope?.channelId ?? settings.channel);
  if (!address) throw new AppError('YouTubeの取得元チャンネルを確認してください。');
  const get = (endpoint, params) => client.get(`${apiUrl}${endpoint}?${new URLSearchParams(params)}`, '配信候補の確認');
  const { items } = await get('channels', { part: 'contentDetails,snippet', ...address.query, fields: 'items(id,snippet/title,contentDetails/relatedPlaylists/uploads)' });
  const channel = items?.length === 1 ? items[0] : null;
  const uploads = channel?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads || !youtubeChannelId.test(channel.id ?? '') || (address.query.id && channel.id !== address.query.id)) {
    throw new AppError('YouTubeチャンネルが見つかりません。チャンネルURL、@ハンドル、またはIDを確認してください。');
  }

  const from = Date.parse(cutoff);
  const filter = vodFilter(settings);
  const checked = new Set();
  const videos = [];
  let pageToken;
  do {
    const page = await get('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: '50',
      fields: 'nextPageToken,items(contentDetails/videoId)', ...(pageToken ? { pageToken } : {}) });
    const ids = [];
    for (const { contentDetails } of page.items ?? []) {
      const id = contentDetails?.videoId;
      if (!videoId(id) || checked.has(id) || skip(archiveKey(youtubeSource(id)))) continue;
      checked.add(id);
      ids.push(id);
    }
    if (ids.length) {
      const details = await get('videos', { part: 'snippet,status,liveStreamingDetails', id: ids.join(','),
        fields: 'items(id,snippet(title,channelId,liveBroadcastContent),status(privacyStatus,uploadStatus),liveStreamingDetails(actualStartTime,actualEndTime))' });
      for (const video of details.items ?? []) {
        const { snippet, status, liveStreamingDetails: live } = video;
        const started = Date.parse(live?.actualStartTime);
        const ended = Date.parse(live?.actualEndTime);
        if (!ids.includes(video.id) || snippet?.channelId !== channel.id || !snippet.title?.trim() ||
            status?.privacyStatus !== 'public' || (status.uploadStatus && status.uploadStatus !== 'processed') ||
            ['live', 'upcoming'].includes(snippet.liveBroadcastContent) ||
            !Number.isFinite(started) || !Number.isFinite(ended) || ended < started || started < from) continue;
        const matchedBy = settings.keywords ? filter.match(video.snippet) : 'all';
        if (matchedBy) {
          const source = youtubeSource(video.id);
          videos.push({ id: archiveKey(source), source, channelId: channel.id, title: snippet.title, createdAt: live.actualStartTime, matchedBy });
        }
      }
    }
    pageToken = page.nextPageToken;
  } while (pageToken);
  videos.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { videos, channelId: channel.id, channelTitle: channel.snippet?.title };
}

const markerFor = (job) => job.source?.platform === 'youtube'
  ? `Archive-Uploader YouTube Archive ${job.source.id}` : `Archive-Uploader Twitch VOD ${job.id}`;

async function findUploaded(client, job) {
  const marker = markerFor(job);
  let pageToken;
  // An expired final request stays blocked if the matching video is not yet visible.
  for (let page = 0; page < 10; page++) {
    const query = new URLSearchParams({ part: 'snippet', playlistId: client.channel.uploads, maxResults: '50',
      ...(pageToken ? { pageToken } : {}) });
    const result = await client.get(`${apiUrl}playlistItems?${query}`);
    const match = result.items.find(({ snippet }) => snippet.description?.split(/\r?\n/).includes(marker) && videoId(snippet.resourceId?.videoId));
    if (match) return match.snippet.resourceId.videoId;
    if (!result.nextPageToken) break;
    pageToken = result.nextPageToken;
  }
  return null;
}

async function startUpload(client, job, size) {
  const fallbackTitle = job.source?.platform === 'youtube' ? `YouTube ${job.source.id}` : `Twitch VOD ${job.id}`;
  const title = Array.from(job.title.replace(/[<>\p{Cc}]/gu, ' ').trim() || fallbackTitle).slice(0, 100).join('');
  const sourceUrl = job.source?.url ?? vodUrl(job.id);
  const response = await client.call('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false', {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': 'video/mp4' },
    body: JSON.stringify({ snippet: { title, categoryId: '22', description: `${sourceUrl}\n\n${markerFor(job)}` },
      status: { privacyStatus: 'private' } })
  });
  if (!response.ok) throw googleResponseError(response, 'アップロードの開始');
  const url = response.headers.get('location');
  await response.body?.cancel();
  if (!sessionUrl(url)) throw new AppError('YouTubeからアップロードの再開先を取得できませんでした。');
  return url;
}

async function uploadReply(response, size) {
  if (response.status === 404 || response.status === 410) { await response.body?.cancel(); return { expired: true }; }
  if (response.status === 308) {
    const range = response.headers.get('range');
    const match = /^(?:bytes=)?0-(\d+)$/.exec(range ?? '');
    const next = match ? Number(match[1]) + 1 : 0;
    await response.body?.cancel();
    if ((range && !match) || !Number.isSafeInteger(next) || next >= size) throw new AppError('YouTubeの受信位置を確認できません。次回照会します。');
    return { next };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw googleResponseError(response, 'アップロード');
  }
  const result = await response.json().catch(() => null);
  if (!videoId(result?.id)) throw new AppError('YouTubeの投稿結果を確認できません。次回照会します。');
  return { id: result.id };
}

export async function postedVideoStatuses(client, ids) {
  const query = new URLSearchParams({ part: 'status,snippet', id: ids.join(',') });
  const { items = [] } = await client.get(`${apiUrl}videos?${query}`);
  return new Map(items.filter((item) => item.snippet?.channelId === client.channel.id)
    .map((item) => [item.id, item.status?.uploadStatus]));
}

export async function uploadVideo(client, job, cipher, persist, progress) {
  if (job.upload && job.upload.channelId !== client.channel.id) {
    throw new AppError('途中の投稿は別のYouTubeチャンネルに紐付いています。元のチャンネルに再接続してください。');
  }
  let url;
  let offset = 0;
  if (job.upload) {
    const { size } = job.upload;
    url = await cipher('unprotect', job.upload.session);
    if (!sessionUrl(url)) throw new AppError('保存されたYouTubeの再開情報を読み取れません。');
    const result = await uploadReply(await client.call(url, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}`, 'Content-Length': '0' } }), size);
    if (result.id) return result.id;
    if (result.expired && job.upload.mayHaveCompleted) {
      const recovered = await findUploaded(client, job);
      if (recovered) return recovered;
      throw new AppError('YouTubeの投稿結果は確認待ちです。時間をおいてもう一度実行すると、投稿済みかどうかを確認します。');
    }
    if (result.expired) url = undefined;
    else offset = result.next;
  }
  const file = await open(job.edit.media, 'r').catch(() => { throw new AppError('投稿予定の動画ファイルを保存先に戻して、もう一度お試しください。'); });
  try {
    const { size } = await file.stat();
    if (!size || (job.upload && job.upload.size !== size)) throw new AppError('投稿予定の動画ファイルが変更されました。元のファイルを保存先に戻してください。');
    if (!url) {
      url = await startUpload(client, job, size);
      job.upload = { channelId: client.channel.id, size, session: await cipher('protect', url), mayHaveCompleted: false };
      await persist();
    }
    await progress?.(offset * 100 / size);
    while (offset < size) {
      const bytes = Buffer.allocUnsafe(Math.min(chunkSize, size - offset));
      for (let read = 0; read < bytes.length; ) {
        const { bytesRead } = await file.read(bytes, read, bytes.length - read, offset + read);
        if (!bytesRead) throw new AppError('投稿予定の動画ファイルを読み取れませんでした。');
        read += bytesRead;
      }
      const end = offset + bytes.length;
      if (end === size && !job.upload.mayHaveCompleted) {
        job.upload.mayHaveCompleted = true;
        await persist();
      }
      const result = await uploadReply(await client.call(url, { method: 'PUT', headers: {
        'Content-Type': 'video/mp4', 'Content-Range': `bytes ${offset}-${end - 1}/${size}`, 'Content-Length': String(bytes.length)
      }, body: bytes }, 300000), size);
      if (result.id) return result.id;
      if (result.expired || result.next <= offset || result.next > end) throw new AppError('YouTubeとのアップロードが中断されました。次回、受信位置を確認して再開します。');
      offset = result.next;
      await progress?.(offset * 100 / size);
    }
    throw new AppError('YouTubeの投稿結果を確認できません。次回照会します。');
  } finally { await file.close(); }
}
