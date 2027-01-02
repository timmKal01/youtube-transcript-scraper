import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVideo, parseChannel, parsePlaylist, uploadsPlaylistId } from '../src/ids.js';
import { parseSrv1, segmentsToText, toSrt, pickTrack, languageList, decodeEntities, describeTracks, trimOverlaps, removeSoundTags } from '../src/captions.js';
import { playlistEntries, continuationToken, YouTube } from '../src/youtube.js';
import { SizeGate, captionUnits, capacityFor } from '../src/sizeGate.js';
import { Progress } from '../src/progress.js';

test('video links in every common form', () => {
    for (const s of [
        'dQw4w9WgXcQ',
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
        'youtube.com/watch?v=dQw4w9WgXcQ',
        'https://youtu.be/dQw4w9WgXcQ?si=abc',
        'https://www.youtube.com/shorts/dQw4w9WgXcQ',
        'https://m.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVM',
        'https://www.youtube.com/embed/dQw4w9WgXcQ',
        'https://www.youtube.com/live/dQw4w9WgXcQ?feature=share',
        'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    ]) assert.deepEqual(parseVideo(s), { id: 'dQw4w9WgXcQ' }, s);
    assert.match(parseVideo('https://www.youtube.com/@mkbhd').error, /channel/);
    assert.match(parseVideo('https://www.youtube.com/playlist?list=PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU').error, /playlist/);
    assert.match(parseVideo('https://vimeo.com/123').error, /isn't a YouTube/);
    assert.match(parseVideo('').error, /Empty/);
});

test('channel links, handles and IDs', () => {
    assert.deepEqual(parseChannel('@mkbhd'), { handle: '@mkbhd' });
    assert.deepEqual(parseChannel('mkbhd'), { handle: '@mkbhd' });
    assert.deepEqual(parseChannel('https://www.youtube.com/@mkbhd/videos'), { handle: '@mkbhd' });
    assert.deepEqual(parseChannel('UCBJycsmduvYEL83R_U4JriQ'), { channelId: 'UCBJycsmduvYEL83R_U4JriQ' });
    assert.deepEqual(parseChannel('https://www.youtube.com/channel/UCBJycsmduvYEL83R_U4JriQ'), { channelId: 'UCBJycsmduvYEL83R_U4JriQ' });
    assert.deepEqual(parseChannel('https://www.youtube.com/c/LinusTechTips'), { url: 'https://www.youtube.com/c/LinusTechTips' });
    assert.deepEqual(parseChannel('https://www.youtube.com/user/schafer5'), { url: 'https://www.youtube.com/user/schafer5' });
    assert.ok(parseChannel('https://example.com/@x').error);
});

test('playlists and channel upload lists', () => {
    assert.deepEqual(parsePlaylist('https://www.youtube.com/playlist?list=PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU'), { id: 'PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU' });
    assert.deepEqual(parsePlaylist('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU'), { id: 'PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU' });
    assert.deepEqual(parsePlaylist('PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU'), { id: 'PLoROMvodv4rMiGQp3WXShtMGgzqpfVfbU' });
    assert.ok(parsePlaylist('https://www.youtube.com/watch?v=dQw4w9WgXcQ').error);
    const ch = 'UCBJycsmduvYEL83R_U4JriQ';
    assert.equal(uploadsPlaylistId(ch, 'all'), 'UUBJycsmduvYEL83R_U4JriQ');
    assert.equal(uploadsPlaylistId(ch, 'videos'), 'UULFBJycsmduvYEL83R_U4JriQ');
    assert.equal(uploadsPlaylistId(ch, 'shorts'), 'UUSHBJycsmduvYEL83R_U4JriQ');
    assert.equal(uploadsPlaylistId(ch, 'streams'), 'UULVBJycsmduvYEL83R_U4JriQ');
});

test('caption file: entities decoded (also double-encoded), tags and blank lines dropped', () => {
    const xml = '<?xml version="1.0" encoding="utf-8" ?><transcript>'
        + '<text start="0.5" dur="2.1">It&amp;#39;s &amp;quot;fine&amp;quot; &amp;amp; good</text>'
        + '<text start="2.6" dur="1.9">line\nbreak <font color="#E5E5E5">here</font></text>'
        + '<text start="4.5" dur="1">   </text>'
        + '<text start="5.5" dur="2">caf&#233; &#x2014; ok</text>'
        + '</transcript>';
    const segs = parseSrv1(xml);
    assert.deepEqual(segs, [
        { start: 0.5, duration: 2.1, text: 'It\'s "fine" & good' },
        { start: 2.6, duration: 1.9, text: 'line break here' },
        { start: 5.5, duration: 2, text: 'café — ok' },
    ]);
    assert.equal(segmentsToText(segs), 'It\'s "fine" & good line break here café — ok');
    assert.equal(decodeEntities('&amp;amp;lt;'), '<');
});

test('SRT: numbered cues, end never past the next start', () => {
    const srt = toSrt([{ start: 0.5, duration: 5, text: 'a' }, { start: 3, duration: 0, text: 'b' }, { start: 3661.25, duration: 1.5, text: 'c' }]);
    assert.equal(srt, '1\n00:00:00,500 --> 00:00:03,000\na\n\n2\n00:00:03,000 --> 00:00:05,000\nb\n\n3\n01:01:01,250 --> 01:01:02,750\nc\n');
});

test('segments: a duration never runs past the next line, and the SRT is unchanged by it', () => {
    // Shaped like automatic captions: each line overlaps the next.
    const raw = [{ start: 0.2, duration: 4.5, text: 'a' }, { start: 2.2, duration: 5.5, text: 'b' }, { start: 4.7, duration: 5.3, text: 'c' }, { start: 4.7, duration: 1, text: 'd' }];
    const trimmed = trimOverlaps(raw);
    assert.deepEqual(trimmed.map((s) => s.duration), [2, 2.5, 0, 1]);
    assert.deepEqual(trimmed.map((s) => s.text), ['a', 'b', 'c', 'd']);
    assert.equal(toSrt(trimmed), toSrt(raw));
    // A line that already ends in time is left alone.
    assert.deepEqual(trimOverlaps([{ start: 1, duration: 1, text: 'x' }, { start: 3, duration: 1, text: 'y' }]), [{ start: 1, duration: 1, text: 'x' }, { start: 3, duration: 1, text: 'y' }]);
});

test('sound and speaker markers: removed from lines, marker-only lines dropped', () => {
    const segs = removeSoundTags([
        { start: 0, duration: 2, text: '[music]' },
        { start: 2, duration: 2, text: '>> Now for probably the worst part' },
        { start: 4, duration: 2, text: '[clears throat] of the day. [Applause]' },
        { start: 6, duration: 2, text: '♪ ♪' },
        { start: 8, duration: 2, text: 'he said >> no, and 3 >> 2 stays' },
        { start: 10, duration: 2, text: 'see [1] and x>>y' },
    ]);
    assert.deepEqual(segs.map((s) => s.text), ['Now for probably the worst part', 'of the day.', 'he said no, and 3 2 stays', 'see and x>>y']);
    assert.deepEqual(segs.map((s) => s.start), [2, 4, 8, 10]);
});

const T = (languageCode, auto = false, extra = {}) => ({
    baseUrl: `https://www.youtube.com/api/timedtext?lang=${languageCode}`,
    languageCode,
    name: { runs: [{ text: `${languageCode}${auto ? ' (auto-generated)' : ''}` }] },
    vssId: `${auto ? 'a.' : '.'}${languageCode}`,
    ...(auto ? { kind: 'asr' } : {}),
    ...extra,
});

test('track choice: language order, written before automatic, regional matches, fallback', () => {
    const tracks = [T('ar'), T('en', true), T('en-GB'), T('es')];
    assert.equal(pickTrack(tracks, { languages: ['en'] }).track.languageCode, 'en-GB');
    assert.equal(pickTrack(tracks, { languages: ['en'], preferManual: false }).track.kind, 'asr');
    assert.equal(pickTrack(tracks, { languages: ['fr', 'es'] }).track.languageCode, 'es');
    const fb = pickTrack([T('de'), T('ja', true)], { languages: ['en'] });
    assert.equal(fb.track.languageCode, 'ja');
    assert.equal(fb.matched, false);
    assert.equal(pickTrack([T('de')], { languages: ['en'], fallbackToAny: false }), null);
    assert.equal(pickTrack([], { languages: ['en'] }), null);
    assert.deepEqual(describeTracks([T('en', true)]), [{ code: 'en', name: 'en (auto-generated)', autoGenerated: true }]);
    assert.deepEqual(languageList('es, EN  pt-BR,es'), ['es', 'en', 'pt-br']);
});

test('playlist answers: old and 2026 layouts, Shorts, nested continuation token', () => {
    const json = {
        contents: [
            { playlistVideoRenderer: { videoId: 'aaaaaaaaaaa', title: { runs: [{ text: 'Old layout' }] } } },
            { playlistVideoRenderer: { videoId: 'bbbbbbbbbbb', isPlayable: false, title: { simpleText: 'Deleted video' } } },
            { lockupViewModel: { contentId: 'ccccccccccc', contentType: 'LOCKUP_CONTENT_TYPE_VIDEO', metadata: { lockupMetadataViewModel: { title: { content: 'New layout' } } } } },
            { lockupViewModel: { contentId: 'PLxxxxxxxxxxxxxxxx', contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST' } },
            { shortsLockupViewModel: { entityId: 'shorts-shelf-item-ddddddddddd', onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: 'ddddddddddd' } } }, overlayMetadata: { primaryText: { content: 'A short' } } } },
            { continuationItemViewModel: { continuationCommand: { innertubeCommand: { continuationCommand: { token: 'NEXT' } } } } },
        ],
    };
    assert.deepEqual(playlistEntries(json), [
        { videoId: 'aaaaaaaaaaa', title: 'Old layout' },
        { videoId: 'ccccccccccc', title: 'New layout' },
        { videoId: 'ddddddddddd', title: 'A short' },
    ]);
    assert.equal(continuationToken(json), 'NEXT');
    assert.equal(continuationToken({ x: { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'OLD' } } } } }), 'OLD');
    assert.equal(continuationToken({}), null);
});

test('player: a client that fails (bot check, 5xx, timeout) falls back to the next one', async () => {
    const yt = new YouTube();
    const asked = [];
    yt.api = async (endpoint, body, { client }) => {
        asked.push(client);
        if (client === 'IOS') throw new Error('YouTube asked this IP to confirm it is not a bot');
        return {
            playabilityStatus: { status: 'OK' },
            videoDetails: { title: 'A video' },
            captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: 'https://example.test/cap', languageCode: 'en' }] } },
        };
    };
    const result = await yt.player('dQw4w9WgXcQ');
    assert.deepEqual(asked, ['IOS', 'ANDROID']);
    assert.equal(result.client, 'ANDROID');
    assert.equal(result.tracks.length, 1);
    assert.equal(result.details.title, 'A video');
});

test('player: when every client fails the error is passed on, not swallowed', async () => {
    const yt = new YouTube();
    yt.api = async () => { throw new Error('boom'); };
    await assert.rejects(() => yt.player('dQw4w9WgXcQ'), /boom/);
});

const listOf = (from, n, token) => ({
    contents: [
        ...Array.from({ length: n }, (_, i) => ({ lockupViewModel: { contentId: `v${String(from + i).padStart(10, '0')}`, contentType: 'LOCKUP_CONTENT_TYPE_VIDEO' } })),
        ...(token ? [{ continuationItemViewModel: { continuationCommand: { token } } }] : []),
    ],
});

test('lists: every page asks only for the fields it needs, and the whole answer stays unused', async () => {
    const yt = new YouTube();
    const asked = [];
    yt.api = async (endpoint, body, { fields }) => {
        asked.push(fields ? 'short' : 'whole');
        return body.continuation ? listOf(100, 50, null) : listOf(0, 100, 'NEXT');
    };
    const { videos } = await yt.playlistVideos('PLx', 500);
    assert.equal(videos.length, 150);
    assert.deepEqual(asked, ['short', 'short']);
    assert.equal(yt.stats.fullLists, 0);
});

test('lists: the whole answer is fetched when the short one is refused, empty or cut off', async () => {
    const refused = () => { throw Object.assign(new Error('YouTube: invalid argument'), { permanent: true }); };
    for (const short of [refused, () => ({}), () => listOf(0, 100, null)]) {
        const yt = new YouTube();
        yt.api = async (endpoint, body, { fields }) => {
            if (body.continuation) return listOf(100, 20, null);
            return fields ? short() : listOf(0, 100, 'NEXT');
        };
        const { videos } = await yt.playlistVideos('PLx', 500);
        assert.equal(videos.length, 120);
        assert.equal(yt.stats.fullLists, 1);
    }
});

test('lists: a full page is enough when no more videos are wanted', async () => {
    const yt = new YouTube();
    yt.api = async () => listOf(0, 100, null);
    assert.equal((await yt.playlistVideos('PLx', 5)).videos.length, 5);
    assert.equal(yt.stats.fullLists, 0);
});

test('lists: a connection problem is passed on, not asked again in full', async () => {
    const yt = new YouTube();
    let calls = 0;
    yt.api = async () => { calls++; throw new Error('timeout'); };
    await assert.rejects(() => yt.playlistVideos('PLx', 5), /timeout/);
    assert.equal(calls, 1);
});

test('caption file: an unreadable address is a plain error, not a TypeError', async () => {
    const yt = new YouTube();
    await assert.rejects(() => yt.captionFile('not a url'), /could not be read/);
});
test('size gate: short captions never wait, long ones take turns, a huge one goes alone', async () => {
    const cap = capacityFor(256);
    const gate = new SizeGate(cap);
    const small = await Promise.all(Array.from({ length: 8 }, () => gate.enter(40_000)));
    assert.equal(gate.waits, 0);
    small.forEach((leave) => leave());
    assert.equal(gate.used, 0);

    const first = await gate.enter(cap * 5); // bigger than the gate: admitted, alone
    let secondIn = false;
    const second = gate.enter(10).then((leave) => { secondIn = true; return leave; });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(secondIn, false);
    first();
    first(); // leaving twice frees the room once
    (await second)();
    assert.equal(gate.used, 0);
});

test('size gate: room is never exceeded and everyone gets in', async () => {
    const gate = new SizeGate(100);
    let inside = 0;
    let peak = 0;
    await Promise.all([60, 60, 30, 100, 5, 500, 40, 1].map(async (n) => {
        const leave = await gate.enter(n);
        inside += Math.min(n, 100);
        peak = Math.max(peak, inside);
        await new Promise((r) => setTimeout(r, 2));
        inside -= Math.min(n, 100);
        leave();
    }));
    assert.ok(peak <= 100);
    assert.equal(gate.used, 0);
});

test('caption size counts 2-byte letters and the SRT copy', () => {
    assert.equal(captionUnits('abcd'), 4);
    assert.equal(captionUnits('abcd', { srt: true }), 6);
    assert.equal(captionUnits('नमस्'), 8);
    assert.equal(capacityFor(undefined), capacityFor(256));
    assert.equal(capacityFor('512'), 2 * capacityFor(256));
});

const good = (videoId, wordCount = 10) => ({ rowType: 'transcript', videoId, found: true, wordCount });
const pages = (rows, calls = []) => async (offset, limit) => { calls.push([offset, limit]); return rows.slice(offset, offset + limit); };

test('progress: a new run has nothing done and reads its rows once', async () => {
    const calls = [];
    const p = await Progress.load(null, pages([], calls));
    assert.equal(p.restarted, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(p.totals(), { processed: 0, transcripts: 0, noTranscript: 0, errors: 0, words: 0 });
});

test('progress: saved rows alone are enough to carry on', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => good(`v${i}`));
    rows.push({ rowType: 'transcript', videoId: 'none', found: false, reason: 'This video has no captions on YouTube.' });
    rows.push({ rowType: 'transcript', videoId: 'bad', found: false, reason: "Couldn't read this video. Not charged; try it again later." });
    rows.push({ rowType: 'error', source: 'video', sourceInput: 'https://vimeo.com/1' });
    const p = await Progress.load(null, pages(rows));
    assert.equal(p.restarted, true);
    assert.deepEqual(p.totals(), { processed: 602, transcripts: 600, noTranscript: 1, errors: 1, words: 6000 });
    assert.ok(p.has('v599') && p.has('none') && p.has('bad') && !p.has('v600'));
    assert.ok(p.hasReported({ rowType: 'error', source: 'video', sourceInput: 'https://vimeo.com/1' }));
    assert.ok(!p.hasReported({ rowType: 'error', source: 'video', sourceInput: 'https://vimeo.com/2' }));
    assert.equal(p.delivered().length, 600);
});

test('progress: survives being saved, keeps the video list, and only reads the rows saved after it', async () => {
    const jobs = [
        { videoId: 'a', source: 'video', sourceInput: 'a' },
        { videoId: 'b', source: 'playlist', sourceInput: 'PL1', playlistTitle: 'My list' },
        { videoId: 'c', source: 'playlist', sourceInput: 'PL1', playlistTitle: 'My list' },
    ];
    const first = new Progress();
    first.setPlan(jobs, { requested: 5, errors: 1, skippedAsSeen: 1, notStarted: 1 });
    first.add(good('a', 7));
    const state = JSON.parse(JSON.stringify(first.toState()));
    assert.equal(state.plan.sources.length, 2);

    const calls = [];
    const p = await Progress.load(state, pages([good('a', 7), good('b', 5)], calls));
    assert.deepEqual(calls, [[1, 250]]);
    assert.deepEqual(p.plannedJobs(), jobs);
    assert.deepEqual(p.delivered(), ['a', 'b']);
    assert.equal(p.totals().words, 12);
    assert.equal(p.plan.counts.requested, 5);
});

test('progress: the same bad link twice in a new run still gets two rows', () => {
    const p = new Progress();
    const row = { rowType: 'error', source: 'video', sourceInput: 'x' };
    p.add(row);
    assert.equal(p.hasReported(row), false);
});
