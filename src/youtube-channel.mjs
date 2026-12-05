export const youtubeChannelId = /^UC[A-Za-z0-9_-]{22}$/;
const handle = /^@[\p{L}\p{M}\p{N}_.\-·]{1,90}$/u;
const username = /^[A-Za-z0-9_-]{1,100}$/;
const channelTabs = /\/(?:featured|videos|shorts|streams|live|playlists|community|posts|about|podcasts|releases)$/;

export function parseYouTubeChannel(input) {
  const text = String(input ?? '').trim();
  if (youtubeChannelId.test(text)) return { value: text, query: { id: text } };
  if (handle.test(text)) {
    const value = text.toLowerCase();
    return { value, query: { forHandle: value } };
  }

  let url;
  try {
    url = new URL(/^(?:(?:www|m)\.)?youtube\.com\//i.test(text) ? `https://${text}` : text);
  } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || !['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(url.hostname) ||
      url.username || url.password || url.port) return null;
  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return null; }
  path = path.replace(/\/$/, '').replace(channelTabs, '');
  const pathHandle = /^\/(@[^/]+)$/.exec(path)?.[1];
  const id = /^\/channel\/([^/]+)$/.exec(path)?.[1];
  if (handle.test(pathHandle ?? '') || youtubeChannelId.test(id ?? '')) return parseYouTubeChannel(pathHandle ?? id);
  const user = /^\/user\/([^/]+)$/.exec(path)?.[1];
  if (username.test(user ?? '')) return { value: `https://www.youtube.com/user/${user}`, query: { forUsername: user } };
  return null;
}
