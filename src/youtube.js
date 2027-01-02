// YouTube's own app API (innertube) for video details, caption lists, playlists, channels and search.
//
// Cost design (see PRICING.md): video details and lists go through residential proxies, each with a field mask, so
// YouTube sends a few KB instead of 50-100 KB. Caption files aren't tied to an IP, so they're fetched without a
// proxy (Apify datacenter proxy as the fallback). A "Sign in to confirm you're not a bot" answer retires that IP
// and the call is retried on a new one. No login, no cookies, no CAPTCHA solving.

import { fetch, ProxyAgent } from 'undici';
import { randomBytes } from 'node:crypto';

const API = 'https://www.youtube.com/youtubei/v1';
const TIMEOUT_MS = 20_000;
const MAX_ATTEMPTS = 4;
const SESSION_MAX_USES = 60;

const CLIENTS = {
    IOS: {
        context: { clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'US' },
        userAgent: 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)',
        clientId: '5',
    },
    ANDROID: {
        context: { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 34, hl: 'en', gl: 'US' },
        userAgent: 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip',
        clientId: '3',
    },
    WEB: {
        context: { clientName: 'WEB', clientVersion: '2.20251110.01.00', hl: 'en', gl: 'US' },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
        clientId: '1',
    },
};

const PLAYER_FIELDS = 'playabilityStatus.status,playabilityStatus.reason,videoDetails,captions';
// Field masks for lists: video IDs and the "load more" token, in the layouts playlistEntries() and continuationToken() read.
// YouTube refuses the whole request if one of these paths can't exist, so only add paths it has accepted.
const under = (path, fields) => fields.map((f) => `${path}.${f}`);
const MORE_TOKEN = 'continuationItemRenderer.continuationEndpoint';
const PLAYLIST_ITEMS = [
    'lockupViewModel.contentId',
    'lockupViewModel.contentType',
    'playlistVideoRenderer.videoId',
    'playlistVideoRenderer.isPlayable',
    'shortsLockupViewModel.entityId',
    'shortsLockupViewModel.onTap.innertubeCommand.reelWatchEndpoint.videoId',
    'continuationItemViewModel',
    MORE_TOKEN,
];
const PLAYLIST_SECTIONS = 'contents.twoColumnBrowseResultsRenderer.tabs.tabRenderer.content.sectionListRenderer.contents';
const SEARCH_SECTIONS = 'contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents';
const FIELDS = {
    playlist: [
        ...under(`${PLAYLIST_SECTIONS}.itemSectionRenderer.contents`, PLAYLIST_ITEMS),
        ...under(`${PLAYLIST_SECTIONS}.itemSectionRenderer.contents.playlistVideoListRenderer.contents`, ['playlistVideoRenderer.videoId', 'playlistVideoRenderer.isPlayable', MORE_TOKEN]),
        ...under(`${PLAYLIST_SECTIONS}.itemSectionRenderer.contents.richGridRenderer.contents`, [
            'richItemRenderer.content.shortsLockupViewModel.entityId',
            'richItemRenderer.content.shortsLockupViewModel.onTap.innertubeCommand.reelWatchEndpoint.videoId',
            MORE_TOKEN,
        ]),
        `${PLAYLIST_SECTIONS}.${MORE_TOKEN}`,
        'header.playlistHeaderRenderer.title',
        'header.pageHeaderRenderer.content.pageHeaderViewModel.title.dynamicTextViewModel.text.content',
        'metadata.playlistMetadataRenderer.title',
        'alerts',
    ].join(','),
    playlistMore: [
        ...under('onResponseReceivedActions.appendContinuationItemsAction.continuationItems', PLAYLIST_ITEMS),
        ...under('onResponseReceivedEndpoints.appendContinuationItemsAction.continuationItems', PLAYLIST_ITEMS),
    ].join(','),
    search: under(SEARCH_SECTIONS, [
        'itemSectionRenderer.contents.videoRenderer.videoId',
        'itemSectionRenderer.contents.shelfRenderer.content.verticalListRenderer.items.videoRenderer.videoId',
        MORE_TOKEN,
    ]).join(','),
    searchMore: under('onResponseReceivedCommands.appendContinuationItemsAction.continuationItems', [
        'itemSectionRenderer.contents.videoRenderer.videoId',
        'itemSectionRenderer.contents.shelfRenderer.content.verticalListRenderer.items.videoRenderer.videoId',
        MORE_TOKEN,
    ]).join(','),
};
/** How many videos YouTube puts on a full page (searches: about 20, with some other results between them). */
const FULL_PAGE = { playlist: 100, search: 15 };
/** Search filter "Type: Video" (YouTube's own encoded value). */
const SEARCH_VIDEOS_ONLY = 'EgIQAQ==';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BOT_RE = /not a bot|unusual traffic|automated queries/i;

export class BotCheckError extends Error {
    constructor() {
        super('YouTube asked this IP to confirm it is not a bot');
        this.name = 'BotCheckError';
    }
}

/** One proxy IP (a session) reused for several calls, so its connection stays open. */
class Session {
    constructor(url) {
        this.agent = url ? new ProxyAgent({ uri: url, keepAliveTimeout: 30_000 }) : undefined;
        this.uses = 0;
        this.retired = false;
    }

    close() {
        this.agent?.close().catch(() => {});
    }
}

export class YouTube {
    /**
     * @param {object} o
     * @param {{ newUrl: (id: string) => Promise<string> } | null} o.residential proxy for YouTube's API (null = direct)
     * @param {{ newUrl: (id: string) => Promise<string> } | null} o.datacenter fallback proxy for caption files
     */
    constructor({ residential = null, datacenter = null } = {}) {
        this.residential = residential;
        this.datacenter = datacenter;
        this.stats = { apiCalls: 0, botChecks: 0, newSessions: 0, captionFiles: 0, captionFallbacks: 0, fullLists: 0 };
        this.dcAgent = null;
    }

    async newSession() {
        this.stats.newSessions++;
        const url = this.residential ? await this.residential.newUrl(`yt${randomBytes(5).toString('hex')}`) : null;
        return new Session(url);
    }

    /** A session to use for the next call: the given one while it's healthy, else a new one. */
    async sessionFor(holder) {
        if (!holder.session || holder.session.retired || holder.session.uses >= SESSION_MAX_USES) {
            holder.session?.close();
            holder.session = await this.newSession();
        }
        holder.session.uses++;
        return holder.session;
    }

    /** POST to an innertube endpoint. Retries on a bot check (new IP), timeouts, 429 and 5xx. */
    async api(endpoint, body, { client = 'WEB', fields = null, holder = {} } = {}) {
        const c = CLIENTS[client];
        let lastError;
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
            const session = await this.sessionFor(holder);
            this.stats.apiCalls++;
            try {
                const res = await fetch(`${API}/${endpoint}?prettyPrint=false`, {
                    method: 'POST',
                    dispatcher: session.agent,
                    headers: {
                        'Content-Type': 'application/json',
                        'User-Agent': c.userAgent,
                        'X-Youtube-Client-Name': c.clientId,
                        'X-Youtube-Client-Version': c.context.clientVersion,
                        ...(fields ? { 'X-Goog-FieldMask': fields } : {}),
                    },
                    body: JSON.stringify({ context: { client: c.context }, ...body }),
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
                const text = await res.text();
                if (res.status === 429) throw new BotCheckError();
                let json;
                try {
                    json = JSON.parse(text);
                } catch {
                    if (BOT_RE.test(text.slice(0, 4000))) throw new BotCheckError();
                    throw new Error(`YouTube sent something that isn't JSON (HTTP ${res.status})`);
                }
                // Only YouTube's own status text counts: a video description could say "not a bot" too.
                if (BOT_RE.test(json.playabilityStatus?.reason ?? '')) throw new BotCheckError();
                if (res.status >= 500) throw new Error(`YouTube answered HTTP ${res.status}`);
                if (!res.ok && !json.playabilityStatus) {
                    const err = new Error(json.error?.message ? `YouTube: ${json.error.message}` : `YouTube answered HTTP ${res.status}`);
                    err.permanent = res.status === 400 || res.status === 404;
                    throw err;
                }
                return json;
            } catch (err) {
                lastError = err.name === 'TimeoutError' || err.name === 'AbortError' ? new Error(`YouTube didn't answer within ${TIMEOUT_MS / 1000} s`) : err;
                if (err.permanent) throw err;
                if (err instanceof BotCheckError) {
                    this.stats.botChecks++;
                    session.retired = true;
                } else if (attempt > 1) {
                    session.retired = true;
                }
                if (attempt < MAX_ATTEMPTS) await sleep(400 * attempt);
            }
        }
        throw lastError;
    }

    /**
     * Video details and caption tracks.
     * @returns {{ status: string, reason: string|null, details: object|null, tracks: object[], translationLanguages: object[] }}
     */
    async player(videoId, holder = {}) {
        let result = null;
        let lastError = null;
        for (const client of ['IOS', 'ANDROID']) {
            let json;
            try {
                json = await this.api('player', { videoId, contentCheckOk: true, racyCheckOk: true }, { client, fields: PLAYER_FIELDS, holder });
            } catch (err) {
                // One client failing (bot check, 5xx, timeout) shouldn't lose the video: try the next one.
                lastError = err;
                if (err.permanent) throw err;
                continue;
            }
            const ps = json.playabilityStatus ?? {};
            const renderer = json.captions?.playerCaptionsTracklistRenderer ?? {};
            result = {
                status: ps.status ?? 'UNKNOWN',
                reason: ps.reason ?? null,
                details: json.videoDetails ?? null,
                tracks: Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [],
                translationLanguages: Array.isArray(renderer.translationLanguages) ? renderer.translationLanguages : [],
                client,
            };
            // The second client only helps when the first says the video can't be played or has no captions.
            if (result.status === 'OK' && result.tracks.length) return result;
        }
        if (!result && lastError) throw lastError;
        return result;
    }

    /**
     * Downloads a caption file (fmt=srv1): directly first, then through the datacenter proxy.
     * (YouTube's machine translation, tlang=, answers 429 from every kind of IP since late 2026, so it isn't offered.)
     */
    async captionFile(baseUrl) {
        this.stats.captionFiles++;
        let lastError;
        let url;
        try {
            url = new URL(baseUrl);
        } catch {
            throw new Error('YouTube gave a caption address that could not be read');
        }
        url.searchParams.set('fmt', 'srv1');
        for (const via of ['direct', 'datacenter', 'direct']) {
            let dispatcher;
            if (via === 'datacenter') {
                if (!this.datacenter) continue;
                this.stats.captionFallbacks++;
                try {
                    this.dcAgent ??= new ProxyAgent(await this.datacenter.newUrl(`cap${randomBytes(4).toString('hex')}`));
                } catch (err) {
                    lastError = err;
                    continue;
                }
                dispatcher = this.dcAgent;
            }
            try {
                const res = await fetch(url, {
                    dispatcher,
                    headers: { 'User-Agent': CLIENTS.IOS.userAgent, 'Accept-Language': 'en' },
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                });
                const body = await res.text();
                if (res.ok && body.includes('<transcript')) return body;
                if (res.ok && body.trim() === '') lastError = new Error('YouTube returned an empty caption file');
                else lastError = new Error(`Caption file: HTTP ${res.status}`);
            } catch (err) {
                lastError = err;
            }
            await sleep(300);
        }
        throw lastError;
    }

    /**
     * One page of a list, asking only for the fields used here. YouTube may move things, so the whole answer is fetched
     * instead when the short one is refused, has no videos, or is a full page without the "load more" token still needed.
     * @param {{ fields: string, entries: (json: object) => object[], fullPage: number, wanted: number }} list
     */
    async listPage(endpoint, body, { fields, entries, fullPage, wanted }, holder) {
        try {
            const json = await this.api(endpoint, body, { client: 'WEB', fields, holder });
            const found = entries(json).length;
            const endsHere = found ? found >= wanted || found < fullPage || continuationToken(json) : findFirst(json, 'alertRenderer');
            if (endsHere) return json;
        } catch (err) {
            if (!err.permanent) throw err;
        }
        this.stats.fullLists++;
        return this.api(endpoint, body, { client: 'WEB', holder });
    }

    /** @handle or /c/ /user/ link → channel ID (UC…). */
    async resolveChannel(spec, holder = {}) {
        if (spec.channelId) return { channelId: spec.channelId, title: null };
        const url = spec.handle ? `https://www.youtube.com/${spec.handle}` : spec.url;
        const json = await this.api('navigation/resolve_url', { url }, { client: 'WEB', fields: 'endpoint.browseEndpoint.browseId', holder });
        const browseId = json.endpoint?.browseEndpoint?.browseId;
        if (!browseId?.startsWith('UC')) {
            const err = new Error(`No channel found at ${url}`);
            err.permanent = true;
            throw err;
        }
        return { channelId: browseId, title: null };
    }

    /**
     * Video IDs in a playlist (also a channel's uploads list), newest first for uploads, up to max.
     * @returns {{ title: string|null, videos: { videoId: string, title: string|null }[] }}
     */
    async playlistVideos(playlistId, max, holder = {}) {
        const videos = [];
        const seen = new Set();
        // YouTube lists only the newest 100 Shorts of a channel, so a full page without a token is normal there.
        const list = { entries: playlistEntries, fullPage: playlistId.startsWith('UUSH') ? Infinity : FULL_PAGE.playlist };
        let json = await this.listPage('browse', { browseId: `VL${playlistId}` }, { ...list, fields: FIELDS.playlist, wanted: max }, holder);
        const alert = findFirst(json, 'alertRenderer');
        const title = findFirst(json, 'playlistHeaderRenderer')?.title?.simpleText
            ?? findFirst(json, 'pageHeaderViewModel')?.title?.dynamicTextViewModel?.text?.content
            ?? json.metadata?.playlistMetadataRenderer?.title ?? null;
        for (let page = 0; page < 80 && videos.length < max; page++) {
            for (const v of playlistEntries(json)) {
                if (seen.has(v.videoId)) continue;
                seen.add(v.videoId);
                videos.push(v);
                if (videos.length >= max) break;
            }
            const token = continuationToken(json);
            if (!token || videos.length >= max) break;
            json = await this.listPage('browse', { continuation: token }, { ...list, fields: FIELDS.playlistMore, wanted: max - videos.length }, holder);
        }
        if (!videos.length && alert) {
            const err = new Error(textOf(alert.text) || 'YouTube says this playlist does not exist');
            err.permanent = true;
            throw err;
        }
        return { title, videos };
    }

    /** Video IDs from a YouTube search (videos only), in YouTube's order, up to max. */
    async searchVideos(query, max, holder = {}) {
        const videos = [];
        const seen = new Set();
        const list = { entries: (answer) => collect(answer, 'videoRenderer'), fullPage: FULL_PAGE.search };
        let json = await this.listPage('search', { query, params: SEARCH_VIDEOS_ONLY }, { ...list, fields: FIELDS.search, wanted: max }, holder);
        for (let page = 0; page < 20 && videos.length < max; page++) {
            for (const r of collect(json, 'videoRenderer')) {
                if (!r.videoId || seen.has(r.videoId)) continue;
                seen.add(r.videoId);
                videos.push({ videoId: r.videoId, title: textOf(r.title) });
                if (videos.length >= max) break;
            }
            const token = continuationToken(json);
            if (!token || videos.length >= max) break;
            json = await this.listPage('search', { continuation: token }, { ...list, fields: FIELDS.searchMore, wanted: max - videos.length }, holder);
        }
        return { videos };
    }
}

/** All values stored under `key` anywhere in a JSON tree. */
export function collect(obj, key, out = []) {
    if (Array.isArray(obj)) {
        for (const v of obj) collect(v, key, out);
    } else if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
            if (k === key) out.push(v);
            else collect(v, key, out);
        }
    }
    return out;
}

export function findFirst(obj, key) {
    return collect(obj, key)[0];
}

/**
 * Videos listed in a playlist answer. YouTube moved playlists from playlistVideoRenderer to lockupViewModel
 * (contentId + contentType) in 2026; both are read.
 */
export function playlistEntries(json) {
    const out = [];
    for (const r of collect(json, 'playlistVideoRenderer')) {
        if (r?.videoId && r.isPlayable !== false) out.push({ videoId: r.videoId, title: textOf(r.title) });
    }
    for (const l of collect(json, 'lockupViewModel')) {
        if (!l?.contentId || !/VIDEO/.test(l.contentType ?? 'VIDEO') || !/^[A-Za-z0-9_-]{11}$/.test(l.contentId)) continue;
        out.push({ videoId: l.contentId, title: l.metadata?.lockupMetadataViewModel?.title?.content ?? null });
    }
    // Shorts lists use shortsLockupViewModel.
    for (const s of collect(json, 'shortsLockupViewModel')) {
        const videoId = s?.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId
            ?? String(s?.entityId ?? '').match(/([A-Za-z0-9_-]{11})$/)?.[1];
        if (videoId) out.push({ videoId, title: s.overlayMetadata?.primaryText?.content ?? s.accessibilityText ?? null });
    }
    return out;
}

/**
 * The "load more" token of a browse or search answer: continuationItemRenderer (search, older lists) or
 * continuationItemViewModel (2026 playlists), sometimes wrapped in a commandExecutorCommand.
 */
export function continuationToken(json) {
    for (const item of [...collect(json, 'continuationItemRenderer'), ...collect(json, 'continuationItemViewModel')]) {
        const token = findToken(item);
        if (token) return token;
    }
    return null;
}

/** The first continuationCommand.token at any depth (the 2026 lists nest one continuationCommand inside another). */
function findToken(obj) {
    if (Array.isArray(obj)) {
        for (const v of obj) {
            const t = findToken(v);
            if (t) return t;
        }
    } else if (obj && typeof obj === 'object') {
        if (typeof obj.continuationCommand?.token === 'string') return obj.continuationCommand.token;
        for (const v of Object.values(obj)) {
            const t = findToken(v);
            if (t) return t;
        }
    }
    return null;
}

export function textOf(t) {
    if (!t) return null;
    if (typeof t === 'string') return t;
    return t.simpleText ?? t.runs?.map((r) => r.text).join('') ?? t.content ?? null;
}
