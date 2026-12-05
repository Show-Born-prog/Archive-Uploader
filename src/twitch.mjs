import { AppError, splitFilter } from './app-store.mjs';
import { inspectArchive, twitchSource } from './archive-source.mjs';

const normalize = (text) => text.normalize('NFKC').toLowerCase();
const normalizeCategory = (text) => {
  const name = normalize(text).trim().replace(/\s+/g, ' ');
  return name === '雑談' ? 'just chatting' : name;
};

export function vodFilter(settings) {
  const keywords = splitFilter(settings.keywords).map(normalize);
  const categories = new Set(splitFilter(settings.categories).map(normalizeCategory));
  return {
    hasCategories: categories.size > 0,
    match(video) {
      if (keywords.some((word) => normalize(video.title).includes(word))) return 'title';
      if (video.categories?.some((name) => categories.has(normalizeCategory(name)))) return 'category';
      return null;
    }
  };
}

export async function request(fetcher, service, url, options = {}, timeout = 30000) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try { return await fetcher(url, { ...options, redirect: 'manual', signal }); }
  catch {
    options.signal?.throwIfAborted();
    throw new AppError(`${service}に接続できませんでした。ネット接続を確認して、もう一度お試しください。`);
  }
}

export async function twitchClient(credentials, fetcher = fetch) {
  if (!credentials) throw new AppError('「接続」タブでTwitch APIを設定してください。');
  const response = await request(fetcher, 'Twitch', 'https://id.twitch.tv/oauth2/token', {
    method: 'POST', body: new URLSearchParams({ ...credentials, grant_type: 'client_credentials' })
  });
  if (!response.ok) throw new AppError(`Twitch APIの認証に失敗しました (${response.status})。Client IDとClient Secretを確認してください。`);
  const { access_token: token } = await response.json();
  if (!token) throw new AppError('Twitch APIからアクセストークンを取得できませんでした。');
  return async (endpoint, query) => {
    const result = await request(fetcher, 'Twitch', `https://api.twitch.tv/helix/${endpoint}?${new URLSearchParams(query)}`, {
      headers: { 'Client-Id': credentials.client_id, Authorization: `Bearer ${token}` }
    });
    if (!result.ok) throw new AppError(`Twitchのアーカイブを確認できませんでした (${result.status})。もう一度お試しください。`);
    return result.json();
  };
}

export async function listVods(helix, settings, cutoff, { categoryCache = {}, inspectCategories = readVodCategories, skip = () => false } = {}) {
  if (!settings.channel) throw new AppError('Twitchチャンネル名を入力して保存してください。');
  const { data: [user] } = await helix('users', { login: settings.channel });
  if (!user) throw new AppError('Twitchチャンネルが見つかりません。チャンネル名を確認してください。');
  const filter = vodFilter(settings);
  const candidates = new Map();
  let after;
  do {
    const page = await helix('videos', { user_id: user.id, type: 'archive', sort: 'time', first: '100', ...(after ? { after } : {}) });
    for (const video of page.data) {
      if (video.type !== 'archive' || video.viewable !== 'public' || !/^\d+$/.test(video.id) || !video.stream_id || !video.title ||
          !Number.isFinite(Date.parse(video.created_at)) || Date.parse(video.created_at) < Date.parse(cutoff) || skip(video.id)) continue;
      const candidate = { id: video.id, title: video.title, createdAt: video.created_at, streamId: video.stream_id };
      if (filter.hasCategories || filter.match(candidate)) candidates.set(video.id, candidate);
    }
    after = page.data.length && page.data.every((video) => Date.parse(video.created_at) < Date.parse(cutoff))
      ? undefined : page.pagination?.cursor;
  } while (after);
  const { data: streams } = await helix('streams', { user_id: user.id });
  const live = new Set(streams.map((stream) => stream.id));
  const videos = [];
  let unverifiedCategories = 0;
  for (const video of candidates.values()) {
    if (live.has(video.streamId)) continue;
    let matchedBy = filter.match(video);
    if (!matchedBy && filter.hasCategories) {
      try {
        video.categories = categoryCache[video.id] ?? await inspectCategories(video.id, settings.channel);
        if (video.categories.length) categoryCache[video.id] = video.categories;
        matchedBy = filter.match(video);
      } catch (error) {
        if (!(error instanceof AppError) || error.code === 'ENOENT') throw error;
        unverifiedCategories++;
      }
    }
    if (matchedBy) videos.push({ ...video, matchedBy });
  }
  videos.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { videos, unverifiedCategories };
}

export async function readVodCategories(id, channel) {
  const { chapters } = await inspectArchive(twitchSource(id), channel);
  return [...new Set((chapters ?? []).map((chapter) => chapter?.title).filter((title) => typeof title === 'string' && title.trim()))];
}
