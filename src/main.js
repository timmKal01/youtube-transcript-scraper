import { Actor, log } from 'apify';
import { YouTube } from './youtube.js';
import { parseVideo, parseChannel, parsePlaylist, uploadsPlaylistId, videoUrl, CHANNEL_CONTENT_PREFIX } from './ids.js';
import { parseSrv1, segmentsToText, toSrt, pickTrack, describeTracks, languageList, isAuto, trackName, trimOverlaps, removeSoundTags } from './captions.js';
import { SizeGate, captionUnits, capacityFor } from './sizeGate.js';

await Actor.init();

/** Must match the event name in this Actor's pay-per-event pricing on Apify. */
const EVENT_TRANSCRIPT = 'transcript';
const EXAMPLE_VIDEOS = ['https://www.youtube.com/watch?v=UF8uR6Z6KLc', 'https://youtu.be/jNQXAC9IVRw'];
const LIMITS = {
    entries: 500,
    perChannel: [10, 5000],
    perPlaylist: [100, 5000],
    perSearch: [20, 500],
    maxVideos: [1000, 20000],
};
const CONCURRENCY = 8;
const DEADLINE_MARGIN_MS = 30_000;
/** Rows in a row that couldn't be saved before the run stops: past that, Apify isn't taking results. */
const MAX_SAVE_FAILURES = 5;
const DEFAULT_SEEN_LIST = 'youtube-transcript-scraper-seen';
const SEEN_KEY = 'video-ids';
const SEEN_LIMIT = 200_000;
const LIST_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/;

const scrapedAt = new Date().toISOString();

const asList = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v])
    .map((x) => (typeof x === 'object' && x !== null ? x.url ?? x.value ?? '' : x))
    .map((x) => String(x ?? '').trim())
    .filter(Boolean);

function wholeNumber(input, name, [def, max]) {
    const v = input[name] ?? def;
    if (!Number.isInteger(v) || v < 1 || v > max) return { error: `${name} must be a whole number from 1 to ${max}.` };
    return { value: v };
}

/** The input as options, or { error } with what to change. */
function readInput(input) {
    const videos = asList(input.videos);
    const channels = asList(input.channels);
    const playlists = asList(input.playlists);
    const searchQueries = asList(input.searchQueries);
    for (const [name, list] of Object.entries({ videos, channels, playlists, searchQueries })) {
        if (list.length > LIMITS.entries) return { error: `Give up to ${LIMITS.entries} entries in ${name} (got ${list.length}).` };
    }
    const nums = {};
    for (const [name, key] of [['maxVideosPerChannel', 'perChannel'], ['maxVideosPerPlaylist', 'perPlaylist'], ['maxVideosPerSearch', 'perSearch'], ['maxVideos', 'maxVideos']]) {
        const r = wholeNumber(input, name, LIMITS[key]);
        if (r.error) return r;
        nums[name] = r.value;
    }
    const channelContent = String(input.channelContent ?? 'videos').toLowerCase();
    if (!CHANNEL_CONTENT_PREFIX[channelContent]) return { error: `channelContent must be one of: ${Object.keys(CHANNEL_CONTENT_PREFIX).join(', ')}.` };
    const languages = languageList(input.language ?? 'en');
    if (languages.some((l) => !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(l))) {
        return { error: `language must be language codes like "en" or "en, es" (got "${input.language}").` };
    }
    const seenListName = String(input.seenListName ?? '').trim() || DEFAULT_SEEN_LIST;
    if (input.onlyNew && !LIST_NAME_RE.test(seenListName)) {
        return { error: 'seenListName must be 3 to 63 characters: lowercase letters, digits and hyphens, starting and ending with a letter or digit.' };
    }
    const nothingGiven = !videos.length && !channels.length && !playlists.length && !searchQueries.length;
    return {
        videos: nothingGiven ? EXAMPLE_VIDEOS : videos,
        usedExample: nothingGiven,
        channels,
        playlists,
        searchQueries,
        channelContent,
        ...nums,
        languages: languages.length ? languages : ['en'],
        fallbackToAnyLanguage: input.fallbackToAnyLanguage !== false,
        preferManualCaptions: input.preferManualCaptions !== false,
        includeTimestamps: input.includeTimestamps !== false,
        includeSrt: input.includeSrt === true,
        removeSoundTags: input.removeSoundTags === true,
        onlyNew: input.onlyNew === true,
        seenListName,
    };
}

const input = (await Actor.getInput()) ?? {};
const opt = readInput(input);
if (opt.error) {
    // Input that can't be used ends with one uncharged row saying what to change, not a failed run.
    await Actor.pushData({ rowType: 'error', title: "Couldn't start (not charged)", error: opt.error, scrapedAt });
    await Actor.setStatusMessage(`Nothing done or charged: ${opt.error}`, { isStatusMessageTerminal: true });
    await Actor.exit();
}

/** The row is saved but its charge failed: saving it again would only make a duplicate. */
const isChargeError = (err) => /charge/i.test(`${err?.clientMethod ?? ''} ${err?.path ?? ''}`);

/**
 * Dataset writes never end a run: retried once, then slimmed, and a row too big for the dataset loses its bulk.
 * Returns { saved, eventChargeLimitReached, overBudget }; overBudget: not saved because the buyer's limit is used up.
 */
async function pushRow(row, eventName = null) {
    const write = async (data) => {
        try {
            const result = await (eventName ? Actor.pushData(data, eventName) : Actor.pushData(data));
            const limitReached = result?.eventChargeLimitReached ?? false;
            // The library drops a row that no longer fits the buyer's limit, and then reports nothing as chargeable.
            const overBudget = limitReached && !result.chargedCount && !Object.keys(result.chargeableWithinLimit ?? {}).length;
            return { saved: !overBudget, overBudget, eventChargeLimitReached: limitReached };
        } catch (err) {
            if (!isChargeError(err)) throw err;
            log.warning(`A row was saved but couldn't be charged: ${err.message}`);
            return { saved: true, eventChargeLimitReached: false };
        }
    };
    try {
        return await write(row);
    } catch (err) {
        log.warning(`Dataset write failed (${err.message}); retrying once.`);
        await new Promise((r) => setTimeout(r, 1000));
        try {
            return await write(row);
        } catch (err2) {
            // A long video's timestamps and SRT can push one row past Apify's dataset item size limit.
            const slim = [{ ...row, srt: undefined }];
            if (row.segments) slim.push({ ...row, srt: undefined, segments: undefined });
            for (const candidate of slim) {
                try {
                    log.warning(`Dataset write failed again (${err2.message}); writing the transcript without its ${candidate.segments === undefined ? 'timestamps and ' : ''}SRT.`);
                    return await write(candidate);
                } catch { /* try the next smaller shape */ }
            }
            log.error(`Could not write a row for ${row.videoId ?? row.title ?? 'the input'}: ${err2.message}`);
            return { saved: false, eventChargeLimitReached: false };
        }
    }
}

if (opt.usedExample) log.info(`No videos, channels, playlists or searches given, so this run uses the example videos: ${EXAMPLE_VIDEOS.join(', ')}.`);

/** Residential IPs for YouTube's API; without them (local runs without proxy access) calls go direct. */
async function proxyConfig(options, label) {
    try {
        return (await Actor.createProxyConfiguration(options)) ?? null;
    } catch (err) {
        log.warning(`${label} proxy not available, going direct: ${err.message}`);
        return null;
    }
}
const yt = new YouTube({
    residential: await proxyConfig({ groups: ['RESIDENTIAL'], countryCode: 'US' }, 'Residential'),
    datacenter: await proxyConfig({}, 'Datacenter'),
});

const summary = {
    requested: 0, processed: 0, transcripts: 0, noTranscript: 0, errors: 0, skippedAsSeen: 0, notStarted: 0, notSaved: 0,
    words: 0, stoppedBecause: null,
};

async function pushError(sourceType, entry, message) {
    summary.errors++;
    await pushRow({ rowType: 'error', title: `${entry}: skipped (not charged)`, source: sourceType, sourceInput: entry, error: message, scrapedAt });
}

// 1. Collect the videos to transcribe, in the order given, each once.
const jobs = [];
const queued = new Set();
const addJob = (videoId, source, sourceInput, extra = {}) => {
    if (queued.has(videoId)) return;
    queued.add(videoId);
    jobs.push({ videoId, source, sourceInput, ...extra });
};
const listHolder = {};

for (const entry of opt.videos) {
    const r = parseVideo(entry);
    if (r.error) await pushError('video', entry, r.error);
    else addJob(r.id, 'video', entry);
}
for (const entry of opt.channels) {
    const spec = parseChannel(entry);
    if (spec.error) {
        await pushError('channel', entry, spec.error);
        continue;
    }
    try {
        const { channelId } = await yt.resolveChannel(spec, listHolder);
        const list = await yt.playlistVideos(uploadsPlaylistId(channelId, opt.channelContent), opt.maxVideosPerChannel, listHolder);
        if (!list.videos.length) await pushError('channel', entry, `This channel has no ${opt.channelContent === 'all' ? 'public uploads' : opt.channelContent} to list.`);
        for (const v of list.videos) addJob(v.videoId, 'channel', entry);
        log.info(`Channel ${entry}: ${list.videos.length} ${opt.channelContent} listed`);
    } catch (err) {
        await pushError('channel', entry, err.message);
    }
}
for (const entry of opt.playlists) {
    const r = parsePlaylist(entry);
    if (r.error) {
        await pushError('playlist', entry, r.error);
        continue;
    }
    try {
        const list = await yt.playlistVideos(r.id, opt.maxVideosPerPlaylist, listHolder);
        for (const v of list.videos) addJob(v.videoId, 'playlist', entry, { playlistTitle: list.title });
        log.info(`Playlist ${entry}: ${list.videos.length} videos listed`);
    } catch (err) {
        await pushError('playlist', entry, err.message);
    }
}
for (const entry of opt.searchQueries) {
    try {
        const list = await yt.searchVideos(entry, opt.maxVideosPerSearch, listHolder);
        if (!list.videos.length) await pushError('search', entry, 'YouTube found no videos for this search.');
        for (const v of list.videos) addJob(v.videoId, 'search', entry);
        log.info(`Search "${entry}": ${list.videos.length} videos listed`);
    } catch (err) {
        await pushError('search', entry, err.message);
    }
}
listHolder.session?.close();
summary.requested = jobs.length;

// 2. Skip videos earlier runs already returned (monitor mode), then apply the per-run cap.
let seenStore = null;
let seen = new Set();
let todo = jobs;
if (opt.onlyNew) {
    try {
        seenStore = await Actor.openKeyValueStore(opt.seenListName);
        seen = new Set((await seenStore.getValue(SEEN_KEY)) ?? []);
        todo = jobs.filter((j) => !seen.has(j.videoId));
        summary.skippedAsSeen = jobs.length - todo.length;
        log.info(`Only new videos: ${seen.size} remembered in "${opt.seenListName}", ${summary.skippedAsSeen} skipped.`);
    } catch (err) {
        // Without the list nothing can be skipped, so every video is transcribed and charged as usual.
        log.warning(`Couldn't read the "already returned" list "${opt.seenListName}": ${err.message}. Transcribing every video this run.`);
        seenStore = null;
    }
}
if (todo.length > opt.maxVideos) {
    log.info(`${todo.length} videos found; this run transcribes the first ${opt.maxVideos} (maxVideos).`);
    summary.notStarted += todo.length - opt.maxVideos;
    todo = todo.slice(0, opt.maxVideos);
}

/** Plain-language reason when YouTube won't give a video's captions. */
function unavailableReason(status, reason) {
    const r = reason ? `${reason}.`.replace(/\.\.$/, '.') : '';
    switch (status) {
        case 'LOGIN_REQUIRED': return `${r || 'YouTube requires sign-in for this video.'} This tool never signs in, so age-restricted and private videos can't be read.`;
        case 'LIVE_STREAM_OFFLINE': return "This live stream hasn't started yet. Captions appear after it has aired.";
        case 'UNPLAYABLE': return r || "YouTube says this video can't be played here (members-only or blocked in the US).";
        case 'ERROR': return r || 'YouTube says this video is unavailable (deleted, private or a wrong ID).';
        default: return r || `YouTube answered "${status}".`;
    }
}

function details(d) {
    if (!d) return {};
    const thumbs = Array.isArray(d.thumbnail?.thumbnails) ? d.thumbnail.thumbnails : [];
    return {
        title: d.title ?? null,
        channelName: d.author ?? null,
        channelId: d.channelId ?? null,
        channelUrl: d.channelId ? `https://www.youtube.com/channel/${d.channelId}` : null,
        durationSeconds: d.lengthSeconds != null ? Number(d.lengthSeconds) : null,
        viewCount: d.viewCount != null ? Number(d.viewCount) : null,
        isLiveContent: d.isLiveContent ?? null,
        keywords: d.keywords ?? [],
        description: d.shortDescription ?? null,
        thumbnailUrl: thumbs.length ? thumbs[thumbs.length - 1].url : null,
    };
}

// 3. Transcribe, CONCURRENCY at a time, each worker on its own residential IP.
const timeoutAt = Actor.getEnv().timeoutAt;
const delivered = [];
const gate = new SizeGate(capacityFor(process.env.ACTOR_MEMORY_MBYTES));
let next = 0;
let stop = false;
let saveFailures = 0;
let inFlight = 0;

/** Transcripts the buyer's maximum cost per run still pays for. */
function budgetLeft() {
    try {
        return Actor.getChargingManager().calculateMaxEventChargeCountWithinLimit(EVENT_TRANSCRIPT);
    } catch {
        return Infinity;
    }
}

/** One video's row. `held.leave` frees its room in the size gate, once the row is saved. */
async function transcribe(job, holder, held) {
    const base = { rowType: 'transcript', videoId: job.videoId, url: videoUrl(job.videoId) };
    const from = { source: job.source, sourceInput: job.sourceInput, ...(job.playlistTitle ? { playlistTitle: job.playlistTitle } : {}), scrapedAt };
    let info;
    try {
        info = await yt.player(job.videoId, holder);
    } catch (err) {
        summary.errors++;
        return { ...base, found: false, reason: `Couldn't read this video from YouTube: ${err.message}. Not charged; try it again later.`, ...from };
    }
    let meta = {};
    try {
        meta = details(info.details);
        const languages = describeTracks(info.tracks);
        if (info.status !== 'OK') {
            summary.noTranscript++;
            return { ...base, found: false, ...meta, reason: unavailableReason(info.status, info.reason), availableLanguages: languages, ...from };
        }
        if (!info.tracks.length) {
            summary.noTranscript++;
            return { ...base, found: false, ...meta, reason: 'This video has no captions on YouTube (none written and none generated), so there is no transcript.', availableLanguages: [], ...from };
        }
        const pick = pickTrack(info.tracks, { languages: opt.languages, preferManual: opt.preferManualCaptions, fallbackToAny: opt.fallbackToAnyLanguage });
        if (!pick) {
            summary.noTranscript++;
            return { ...base, found: false, ...meta, reason: `No captions in ${opt.languages.join(', ')}. Turn on fallbackToAnyLanguage or pick one of availableLanguages.`, availableLanguages: languages, ...from };
        }
        let segments;
        try {
            const xml = await yt.captionFile(pick.track.baseUrl);
            held.leave = await gate.enter(captionUnits(xml, { srt: opt.includeSrt }));
            segments = parseSrv1(xml);
        } catch (err) {
            summary.errors++;
            return { ...base, found: false, ...meta, reason: `The caption file couldn't be downloaded: ${err.message}. Not charged; try again later.`, availableLanguages: languages, ...from };
        }
        if (!segments.length) {
            summary.noTranscript++;
            return { ...base, found: false, ...meta, reason: 'YouTube returned an empty caption file for this video.', availableLanguages: languages, ...from };
        }
        if (opt.removeSoundTags) {
            segments = removeSoundTags(segments);
            if (!segments.length) {
                summary.noTranscript++;
                return { ...base, found: false, ...meta, reason: 'The captions only had sound markers like [music], no speech, so there is no transcript. Not charged.', availableLanguages: languages, ...from };
            }
        }
        segments = trimOverlaps(segments);
        const text = segmentsToText(segments);
        const wordCount = text.split(/\s+/).filter(Boolean).length;
        return {
            ...base,
            found: true,
            ...meta,
            language: pick.track.languageCode,
            languageName: trackName(pick.track),
            isAutoGenerated: isAuto(pick.track),
            languageMatched: pick.matched,
            availableLanguages: languages,
            wordCount,
            text,
            ...(opt.includeTimestamps ? { segments } : {}),
            ...(opt.includeSrt ? { srt: toSrt(segments) } : {}),
            ...(opt.usedExample ? { exampleInput: true } : {}),
            ...from,
        };
    } catch (err) {
        // Whatever YouTube sent, one video can't end the run: it gets a free row saying what happened.
        summary.errors++;
        log.warning(`Unexpected error on ${job.videoId}: ${err.message}`);
        return { ...base, found: false, ...meta, reason: `This video couldn't be processed (${err.message}). Not charged; try it again later.`, ...from };
    }
}

async function worker() {
    const holder = {};
    while (!stop && next < todo.length) {
        if (timeoutAt && Date.now() > new Date(timeoutAt).getTime() - DEADLINE_MARGIN_MS) {
            summary.stoppedBecause = 'time limit';
            stop = true;
            break;
        }
        // Never start more videos than the buyer's limit can pay for: Apify aborts a run that charges past it.
        // A worker that finds the rest of the budget spoken for leaves; the ones still busy carry on if any is left.
        if (budgetLeft() <= inFlight) {
            if (!inFlight) {
                summary.stoppedBecause = 'maximum cost per run';
                stop = true;
            }
            break;
        }
        const job = todo[next++];
        const held = {};
        inFlight++;
        let row;
        try {
            row = await transcribe(job, holder, held);
        } catch (err) {
            // Last line of defence: a video that throws still becomes a free row, never a failed run.
            summary.errors++;
            log.warning(`Unexpected error on ${job.videoId}: ${err.message}`);
            row = { rowType: 'transcript', videoId: job.videoId, url: videoUrl(job.videoId), found: false, reason: `This video couldn't be processed (${err.message}). Not charged; try it again later.`, source: job.source, sourceInput: job.sourceInput, scrapedAt };
        }
        summary.processed++;
        const result = await pushRow(row, row.found ? EVENT_TRANSCRIPT : null);
        held.leave?.();
        inFlight--;
        if (result.overBudget) {
            summary.processed--;
            summary.stoppedBecause = 'maximum cost per run';
            stop = true;
            break;
        }
        if (!result.saved) {
            // Not counted as delivered, so a monitor picks the video up again next time.
            summary.notSaved++;
            if (++saveFailures >= MAX_SAVE_FAILURES && !stop) {
                summary.stoppedBecause = 'Apify refused to save the results';
                stop = true;
            }
        } else {
            saveFailures = 0;
            if (row.found) {
                summary.transcripts++;
                summary.words += row.wordCount;
                delivered.push(job.videoId);
            }
            if (result.eventChargeLimitReached && next < todo.length) {
                summary.stoppedBecause = 'maximum cost per run';
                stop = true;
            }
        }
        if (summary.processed % 50 === 0) log.info(`Progress: ${summary.processed}/${todo.length} videos, ${summary.transcripts} transcripts`);
    }
    holder.session?.close();
}

log.info(`Transcribing ${todo.length} video(s)`, { languages: opt.languages, onlyNew: opt.onlyNew });
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
summary.notStarted += todo.length - summary.processed;
if (summary.stoppedBecause) log.warning(`Stopped early (${summary.stoppedBecause}); ${summary.notStarted} video(s) not started.`);

if (opt.onlyNew && seenStore && delivered.length) {
    // Newest last, so the oldest IDs drop off first once the list is full.
    try {
        await seenStore.setValue(SEEN_KEY, [...seen, ...delivered].slice(-SEEN_LIMIT));
    } catch (err) {
        // The transcripts are already delivered; a store write that fails must not fail the run.
        log.warning(`Couldn't save the "already returned" list "${opt.seenListName}": ${err.message}. The next run will return these videos again.`);
    }
}

if (summary.transcripts === 0 && !summary.notSaved) {
    // An empty dataset looks the same as a broken run, so say why nothing came back.
    const skipped = summary.skippedAsSeen ? ` ${summary.skippedAsSeen} video(s) were skipped because earlier runs returned them (list "${opt.seenListName}").` : '';
    const reason = summary.requested === 0
        ? 'No videos were found from the input. See the rows above for each entry.'
        : !todo.length
            ? `Nothing new:${skipped}`
            : `None of the ${summary.processed} video(s) checked had a transcript that could be returned; each has a row saying why.${skipped}`;
    await pushRow({ rowType: 'note', title: 'No transcripts in this run (not charged)', note: reason, scrapedAt });
}

try {
    await Actor.setValue('SUMMARY', { ...summary, languages: opt.languages, onlyNew: opt.onlyNew, youtube: yt.stats, waitedForMemory: gate.waits, scrapedAt });
} catch (err) {
    log.warning(`Couldn't save the run summary: ${err.message}`);
}
await Actor.setStatusMessage(
    `${summary.transcripts} transcript(s) from ${summary.processed} video(s)`
    + `${summary.noTranscript ? `; ${summary.noTranscript} without captions` : ''}`
    + `${summary.skippedAsSeen ? `; ${summary.skippedAsSeen} skipped as already returned` : ''}`
    + `${summary.errors ? `; ${summary.errors} problem(s), see the uncharged rows` : ''}`
    + `${summary.notSaved ? `; ${summary.notSaved} couldn't be saved (not charged)` : ''}`
    + `${summary.stoppedBecause ? `; stopped early (${summary.stoppedBecause})` : ''}.`,
    { isStatusMessageTerminal: true },
);
// A run that couldn't save anything must not look like a success.
await Actor.exit({ exitCode: summary.notSaved && !summary.transcripts ? 1 : 0 });
