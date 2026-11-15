// Turns what people paste (links in any YouTube form, bare IDs, @handles) into IDs. Pure functions, no network.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE_RE = /^@[A-Za-z0-9._-]{3,100}$/;
const PLAYLIST_ID_RE = /^(?:PL|UU|LL|FL|OL|RD|UL|OLAK5uy_)[A-Za-z0-9_-]{10,}$/;
const YT_HOST_RE = /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be)$/i;

/** Parses a URL, adding https:// when someone pasted "youtube.com/..." without it. */
function toUrl(text) {
    const t = text.trim();
    try {
        return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
    } catch {
        return null;
    }
}

/**
 * A video link or ID → { id } or { error }.
 * Handles watch?v=, youtu.be/, /shorts/, /embed/, /live/, /v/, m. and music. hosts.
 */
export function parseVideo(input) {
    const text = String(input ?? '').trim();
    if (!text) return { error: 'Empty entry.' };
    if (VIDEO_ID_RE.test(text)) return { id: text };
    const url = toUrl(text);
    if (!url || !YT_HOST_RE.test(url.hostname)) return { error: `"${text}" isn't a YouTube video link or an 11-character video ID.` };
    let id = null;
    if (/youtu\.be$/i.test(url.hostname)) id = url.pathname.split('/')[1];
    else if (url.searchParams.get('v')) id = url.searchParams.get('v');
    else {
        const m = url.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([A-Za-z0-9_-]{11})/);
        if (m) id = m[1];
    }
    if (id && VIDEO_ID_RE.test(id)) return { id };
    if (/^\/(?:@|channel\/|c\/|user\/)/.test(url.pathname)) return { error: `"${text}" is a channel. Put it under Channels.` };
    if (url.searchParams.get('list')) return { error: `"${text}" is a playlist. Put it under Playlists.` };
    return { error: `No video ID found in "${text}".` };
}

/**
 * A channel link, @handle or UC… ID → { channelId } | { handle } | { url } (to resolve) | { error }.
 */
export function parseChannel(input) {
    const text = String(input ?? '').trim();
    if (!text) return { error: 'Empty entry.' };
    if (CHANNEL_ID_RE.test(text)) return { channelId: text };
    if (HANDLE_RE.test(text)) return { handle: text };
    if (/^[A-Za-z0-9._-]{3,100}$/.test(text) && !text.includes('.')) return { handle: `@${text}` };
    const url = toUrl(text);
    if (!url || !YT_HOST_RE.test(url.hostname)) return { error: `"${text}" isn't a YouTube channel link, @handle or channel ID.` };
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'channel' && CHANNEL_ID_RE.test(parts[1] ?? '')) return { channelId: parts[1] };
    if (parts[0]?.startsWith('@')) return { handle: decodeURIComponent(parts[0]) };
    if ((parts[0] === 'c' || parts[0] === 'user') && parts[1]) return { url: `https://www.youtube.com/${parts[0]}/${parts[1]}` };
    if (parts[0] && !['watch', 'shorts', 'playlist', 'results', 'embed', 'live'].includes(parts[0])) return { url: `https://www.youtube.com/${parts[0]}` };
    return { error: `"${text}" isn't a channel link. Use a link like https://www.youtube.com/@name.` };
}

/** A playlist link or ID → { id } or { error }. */
export function parsePlaylist(input) {
    const text = String(input ?? '').trim();
    if (!text) return { error: 'Empty entry.' };
    if (PLAYLIST_ID_RE.test(text)) return { id: text };
    const url = toUrl(text);
    const list = url && YT_HOST_RE.test(url.hostname) ? url.searchParams.get('list') : null;
    if (list && /^[A-Za-z0-9_-]{10,}$/.test(list)) return { id: list };
    return { error: `"${text}" isn't a playlist link (it needs list=…) or a playlist ID.` };
}

/** Which uploads list of a channel to read: all uploads, or only videos, Shorts or live streams. */
export const CHANNEL_CONTENT_PREFIX = { all: 'UU', videos: 'UULF', shorts: 'UUSH', streams: 'UULV' };

/** The playlist ID that holds a channel's uploads of one kind (UC… → UU…/UULF…/UUSH…/UULV…). */
export function uploadsPlaylistId(channelId, content = 'videos') {
    const prefix = CHANNEL_CONTENT_PREFIX[content] ?? 'UULF';
    return `${prefix}${channelId.slice(2)}`;
}

export function videoUrl(id) {
    return `https://www.youtube.com/watch?v=${id}`;
}
