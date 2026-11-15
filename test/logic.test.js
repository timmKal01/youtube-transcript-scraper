import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseVideo, parseChannel, parsePlaylist, uploadsPlaylistId } from '../src/ids.js';
import { parseSrv1, segmentsToText, toSrt, pickTrack, languageList, decodeEntities, describeTracks } from '../src/captions.js';
import { playlistEntries, continuationToken } from '../src/youtube.js';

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
