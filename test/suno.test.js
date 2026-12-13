'use strict';
// Suno support: URL parsing, public API metadata, playlist paging and the
// AES-GCM/AES-CTR media pipeline. Fully offline (fetch is injected).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'musicbot-suno-'));
process.env.DOWNLOAD_DIR = TMP;
process.env.LOG_DIR = TMP;
process.env.LOG_LEVEL = 'error';
process.env.SUNO_SESSION_COOKIE = '';

const suno = require('../src/download/suno');
const { newDownloadPath } = require('../src/download/downloadPaths');
const DownloadProgressManager = require('../src/download/ProgressManager');

const SONG_ID = '19b5c9d5-02d8-47b2-8522-c101eda56261';
const PLAYLIST_ID = '990fd5fe-70d2-449b-8a4d-3cb0a7d3e805';
const SHORT_CODE = '5Q5cTryAp1xDtlFS';
const SHORT_URL = `https://suno.com/s/${SHORT_CODE}`;
const SONG_URL = `https://suno.com/song/${SONG_ID}`;
const PLAYLIST_URL = `https://suno.com/playlist/${PLAYLIST_ID}`;
const SUNO_API = 'https://studio-api.prod.suno.com/api';
const MEDIA_URL = `https://d2example.cloudfront.net/1/clip/${SONG_ID}.m4a`;

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
});

// --- AES helpers used to build a fake rights response -----------------------
async function importGcmKey(token) {
    const digest = await crypto.webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    return crypto.webcrypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt']);
}

async function wrapValue(value, token, aad) {
    const key = await importGcmKey(token);
    const iv = crypto.randomBytes(12);
    const ciphertext = Buffer.from(await crypto.webcrypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
        key,
        value
    ));
    return Buffer.concat([iv, ciphertext]).toString('base64');
}

function encryptMedia(plain, key, iv) {
    const cipher = crypto.createCipheriv(key.length === 32 ? 'aes-256-ctr' : 'aes-128-ctr', key, iv);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
}

test('parseSunoUrl accepts public song and playlist links', () => {
    assert.deepEqual(suno.parseSunoUrl(SONG_URL), { type: 'song', id: SONG_ID });
    assert.deepEqual(suno.parseSunoUrl(`https://www.suno.com/song/${SONG_ID}/`), { type: 'song', id: SONG_ID });
    assert.deepEqual(suno.parseSunoUrl(`https://suno.ai/song/${SONG_ID}?si=tracking`), { type: 'song', id: SONG_ID });
    assert.deepEqual(suno.parseSunoUrl(PLAYLIST_URL), { type: 'playlist', id: PLAYLIST_ID });
    assert.equal(suno.isSunoUrl(SONG_URL), true);
    assert.equal(suno.isSunoPlaylistUrl(PLAYLIST_URL), true);
    assert.equal(suno.isSunoPlaylistUrl(SONG_URL), false);
});

test('parseSunoUrl rejects foreign hosts, other paths and broken ids', () => {
    assert.equal(suno.parseSunoUrl('https://example.com/song/' + SONG_ID), null);
    assert.equal(suno.parseSunoUrl('https://suno.com.evil.example/song/' + SONG_ID), null);
    assert.equal(suno.parseSunoUrl('ftp://suno.com/song/' + SONG_ID), null);
    assert.equal(suno.parseSunoUrl('https://suno.com/song/not-a-uuid'), null);
    assert.equal(suno.parseSunoUrl('https://suno.com/album/' + SONG_ID), null);
    assert.equal(suno.parseSunoUrl('not a url'), null);
    assert.equal(suno.parseSunoUrl(''), null);
});

test('canonicalSunoUrl strips tracking parameters', () => {
    assert.equal(suno.canonicalSunoUrl(`https://www.suno.com/song/${SONG_ID}?si=abc`), SONG_URL);
    assert.equal(suno.canonicalSunoUrl(PLAYLIST_URL), PLAYLIST_URL);
    assert.equal(suno.canonicalSunoUrl('https://example.com/song/' + SONG_ID), null);
    assert.equal(suno.canonicalSunoUrl(SHORT_URL), null);
});

test('parseSunoUrl accepts share links and keeps the case of the code', () => {
    assert.deepEqual(suno.parseSunoUrl(SHORT_URL), { type: 'short', id: SHORT_CODE });
    assert.deepEqual(suno.parseSunoUrl(`https://www.suno.ai/s/${SHORT_CODE}/?si=x`), { type: 'short', id: SHORT_CODE });
    assert.equal(suno.isSunoUrl(SHORT_URL), true);
    assert.equal(suno.isSunoShortUrl(SHORT_URL), true);
    assert.equal(suno.isSunoPlaylistUrl(SHORT_URL), false);
    assert.equal(suno.isSunoShortUrl(SONG_URL), false);

    assert.equal(suno.parseSunoUrl('https://suno.com/s/ab'), null);
    assert.equal(suno.parseSunoUrl('https://suno.com/s/'), null);
    assert.equal(suno.parseSunoUrl('https://suno.com/s/bad code'), null);
});

test('resolveSunoLink follows the redirect of a share link', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        return new Response(null, { status: 307, headers: { Location: `/song/${SONG_ID}?sh=${SHORT_CODE}` } });
    };

    assert.deepEqual(await suno.resolveSunoLink(SHORT_URL, { fetchImpl }), { type: 'song', id: SONG_ID });
    assert.equal(await suno.resolveSunoUrl(SHORT_URL, { fetchImpl }), SONG_URL);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(url => url === SHORT_URL));
});

test('resolveSunoLink also works when the client already followed the redirect', async () => {
    const fetchImpl = async () => ({ url: `${SONG_URL}?sh=${SHORT_CODE}`, headers: new Headers(), body: null });
    assert.deepEqual(await suno.resolveSunoLink(SHORT_URL, { fetchImpl }), { type: 'song', id: SONG_ID });
});

test('resolveSunoLink passes normal links through and rejects broken ones', async () => {
    const failFetch = async () => { throw new Error('must not fetch'); };
    assert.deepEqual(await suno.resolveSunoLink(SONG_URL, { fetchImpl: failFetch }), { type: 'song', id: SONG_ID });
    assert.deepEqual(await suno.resolveSunoLink(PLAYLIST_URL, { fetchImpl: failFetch }), { type: 'playlist', id: PLAYLIST_ID });

    await assert.rejects(
        () => suno.resolveSunoLink(SHORT_URL, { fetchImpl: async () => new Response(null, { status: 200 }) }),
        /konnte nicht aufgelöst werden/
    );
    await assert.rejects(
        () => suno.resolveSunoLink('https://example.com/s/' + SHORT_CODE, { fetchImpl: failFetch }),
        /Kein gültiger Suno-Link/
    );
});

test('getSunoTrackInfo resolves a share link before reading the clip', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url === SHORT_URL) {
            return new Response(null, { status: 307, headers: { Location: `/song/${SONG_ID}?sh=${SHORT_CODE}` } });
        }
        return jsonResponse({ id: SONG_ID, title: 'Share Song', duration: 90 });
    };

    const info = await suno.getSunoTrackInfo(SHORT_URL, { fetchImpl });

    assert.equal(info.title, 'Share Song');
    assert.equal(info.duration, '1:30');
    assert.equal(info.url, SONG_URL);
    assert.deepEqual(calls, [SHORT_URL, `${SUNO_API}/clip/${SONG_ID}`]);
});

test('getSessionToken accepts a bare JWT and a full cookie string', () => {
    assert.equal(suno.getSessionToken('a.b.c'), 'a.b.c');
    assert.equal(suno.getSessionToken('__session=a.b.c; other=1'), 'a.b.c');
    assert.equal(suno.getSessionToken('other=1; __session=eyJh%2Eb.c'), 'eyJh.b.c');
    assert.equal(suno.getSessionToken(''), '');
});

test('getSunoTrackInfo reads public clip metadata without a token', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, headers: init.headers });
        return jsonResponse({ id: SONG_ID, title: 'Test Song', duration: 123 });
    };

    const info = await suno.getSunoTrackInfo(SONG_URL, { fetchImpl });

    assert.equal(info.title, 'Test Song');
    assert.equal(info.duration, '2:03');
    assert.equal(info.url, SONG_URL);
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/clip\/19b5c9d5-/);
    assert.equal(calls[0].headers.Authorization, undefined);
});

test('getSunoTrackInfo falls back to the session endpoint for non-public clips', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (url.includes('/clip/')) return jsonResponse({ detail: 'Unauthorized' }, 401);
        return jsonResponse({ clips: [{ id: SONG_ID, title: 'Privater Song', duration: 61 }] });
    };

    const info = await suno.getSunoTrackInfo(SONG_URL, { fetchImpl, token: 'session.jwt.token' });

    assert.equal(info.title, 'Privater Song');
    assert.equal(info.duration, '1:01');
    assert.equal(calls.length, 2);
    assert.equal(calls[1].headers.Authorization, 'Bearer session.jwt.token');
});

test('getSunoTrackInfo explains missing access without a session token', async () => {
    const fetchImpl = async () => jsonResponse({ detail: 'Unauthorized' }, 401);

    await assert.rejects(
        () => suno.getSunoTrackInfo(SONG_URL, { fetchImpl }),
        /nicht öffentlich.*SUNO_SESSION_COOKIE/
    );
});

test('selectMediaUrl prefers progressive media and rejects foreign hosts', () => {
    const clip = {
        media_urls: [
            { url: 'https://hls.example.com/stream.m3u8', delivery: 'stream' },
            { url: MEDIA_URL, delivery: 'progressive', content_type: 'm4a-opus' }
        ]
    };
    assert.deepEqual(suno.selectMediaUrl(clip), { url: MEDIA_URL, contentType: 'm4a-opus' });

    assert.throws(
        () => suno.selectMediaUrl({ media_urls: [{ url: 'https://evil.example.net/x.m4a', delivery: 'progressive' }] }),
        /unerwartete Medien-URL/
    );
    assert.throws(
        () => suno.selectMediaUrl({ media_urls: [{ url: 'http://d2example.cloudfront.net/x.m4a' }] }),
        /unsichere Medien-URL/
    );
    assert.throws(
        () => suno.selectMediaUrl({ media_urls: [] }),
        /keine herunterladbare Audiodatei/
    );
});

test('downloadSunoTo decrypts AES-CTR media and reports yt-dlp style progress', async () => {
    const key = crypto.randomBytes(16);
    const iv = crypto.randomBytes(16);
    const glt = 'rights.glt.token';
    const plain = Buffer.concat([
        Buffer.from([0x00, 0x00, 0x00, 0x20]),
        Buffer.from('ftypisom', 'latin1'),
        crypto.randomBytes(8192)
    ]);
    const encrypted = encryptMedia(plain, key, iv);

    const requested = [];
    const fetchImpl = async (url) => {
        requested.push(url);
        if (url.endsWith('/mango/rights')) {
            return jsonResponse({
                key: await wrapValue(key, glt, SONG_ID),
                iv: await wrapValue(iv, glt, SONG_ID),
                glt
            });
        }
        if (url === MEDIA_URL) {
            return new Response(encrypted, { headers: { 'Content-Length': String(encrypted.length) } });
        }
        if (url.includes(`/clip/${SONG_ID}`)) {
            return jsonResponse({
                id: SONG_ID,
                title: 'Encrypted Song',
                duration: 12,
                media_urls: [{ url: MEDIA_URL, delivery: 'progressive', content_type: 'm4a-opus' }]
            });
        }
        return jsonResponse({ detail: 'not found' }, 404);
    };

    const progress = [];
    const filepath = newDownloadPath('m4a');
    const result = await suno.downloadSunoTo(filepath, SONG_URL, (line) => progress.push(line), { fetchImpl });

    assert.equal(result.filepath, filepath);
    assert.equal(result.mime, 'm4a-opus');
    assert.deepEqual(fs.readFileSync(filepath), plain);
    assert.equal(fs.existsSync(`${filepath}.part`), false);

    const done = progress.at(-1);
    assert.match(done, /^\[download\] 100\.0% of \d+\.\d\dMiB at \d+\.\d\dMiB\/s ETA \d\d:\d\d$/);

    const parsed = new DownloadProgressManager().parseProgress(done);
    assert.ok(parsed);
    assert.equal(parsed.percent, 100);
    assert.match(parsed.speed, /MiB\/s$/);
    assert.match(parsed.eta, /^\d\d:\d\d$/);

    assert.ok(requested.includes(MEDIA_URL));
});

test('downloadSunoTo removes partial files and surfaces CDN failures', async () => {
    const key = crypto.randomBytes(16);
    const iv = crypto.randomBytes(16);
    const glt = 'rights.glt.token';

    const fetchImpl = async (url) => {
        if (url.endsWith('/mango/rights')) {
            return jsonResponse({
                key: await wrapValue(key, glt, SONG_ID),
                iv: await wrapValue(iv, glt, SONG_ID),
                glt
            });
        }
        if (url === MEDIA_URL) return new Response('denied', { status: 403 });
        if (url.includes(`/clip/${SONG_ID}`)) {
            return jsonResponse({ id: SONG_ID, title: 'X', media_urls: [{ url: MEDIA_URL, delivery: 'progressive' }] });
        }
        return new Response('denied', { status: 403 });
    };

    const filepath = newDownloadPath('m4a');
    await assert.rejects(() => suno.downloadSunoTo(filepath, SONG_URL, null, { fetchImpl }), /HTTP 403/);
    assert.equal(fs.existsSync(filepath), false);
    assert.equal(fs.existsSync(`${filepath}.part`), false);
});

test('downloadSunoTo refuses playlist URLs', async () => {
    await assert.rejects(
        () => suno.downloadSunoTo(newDownloadPath(), PLAYLIST_URL, null, { fetchImpl: async () => jsonResponse({}) }),
        /Playlist, kein einzelner Song/
    );
});

test('downloadSunoTo follows share links and refuses playlist targets', async () => {
    const fetchImpl = async () => new Response(null, { status: 307, headers: { Location: `/playlist/${PLAYLIST_ID}` } });
    await assert.rejects(
        () => suno.downloadSunoTo(newDownloadPath(), SHORT_URL, null, { fetchImpl }),
        /Playlist, kein einzelner Song/
    );
});

test('getSunoPlaylistEntries resolves a share link to the playlist', async () => {
    const fetchImpl = async (url) => {
        if (url === SHORT_URL) {
            return new Response(null, { status: 307, headers: { Location: `/playlist/${PLAYLIST_ID}?sh=${SHORT_CODE}` } });
        }
        const page = Number(new URL(url).searchParams.get('page'));
        return jsonResponse(page === 1
            ? {
                name: 'Geteilte Liste',
                num_total_results: 1,
                playlist_clips: [{ clip: { id: SONG_ID, title: 'Eins', metadata: { duration: 60 } } }]
            }
            : { name: 'Geteilte Liste', num_total_results: 1, playlist_clips: [] });
    };

    const playlist = await suno.getSunoPlaylistEntries(SHORT_URL, { fetchImpl });

    assert.equal(playlist.playlistTitle, 'Geteilte Liste');
    assert.deepEqual(playlist.entries.map(e => e.url), [SONG_URL]);
});

test('getSunoPlaylistEntries pages through a playlist and keeps the order', async () => {
    const ids = [
        '11111111-1111-1111-1111-111111111111',
        '22222222-2222-2222-2222-222222222222',
        '33333333-3333-3333-3333-333333333333'
    ];
    const pages = {
        1: {
            name: 'Meine Suno-Playlist',
            num_total_results: 3,
            playlist_clips: [
                { clip: { id: ids[0], title: 'Erster', metadata: { duration: 90 } } },
                { clip: { id: ids[1], title: 'Zweiter', metadata: { duration: 125 } } }
            ]
        },
        2: {
            name: 'Meine Suno-Playlist',
            num_total_results: 3,
            playlist_clips: [{ clip: { id: ids[2], title: 'Dritter', metadata: { duration: 30 } } }]
        },
        3: { name: 'Meine Suno-Playlist', num_total_results: 3, playlist_clips: [] }
    };
    const requestedPages = [];
    const fetchImpl = async (url) => {
        const page = Number(new URL(url).searchParams.get('page'));
        requestedPages.push(page);
        return jsonResponse(pages[page] || { name: 'Meine Suno-Playlist', playlist_clips: [] });
    };

    const playlist = await suno.getSunoPlaylistEntries(PLAYLIST_URL, { fetchImpl });

    assert.equal(playlist.playlistTitle, 'Meine Suno-Playlist');
    assert.deepEqual(playlist.entries.map(e => e.title), ['Erster', 'Zweiter', 'Dritter']);
    assert.deepEqual(playlist.entries.map(e => e.url), ids.map(id => `https://suno.com/song/${id}`));
    assert.deepEqual(playlist.entries.map(e => e.duration), ['1:30', '2:05', '0:30']);
    assert.deepEqual(requestedPages, [1, 2]);
});

test('getSunoPlaylistEntries rejects empty playlists', async () => {
    const fetchImpl = async () => jsonResponse({ name: 'Leer', num_total_results: 0, playlist_clips: [] });
    await assert.rejects(() => suno.getSunoPlaylistEntries(PLAYLIST_URL, { fetchImpl }), /keine abrufbaren Songs/);
});

test('emitProgress produces lines the existing progress parser understands', () => {
    const lines = [];
    suno.emitProgress((line) => lines.push(line), { percent: 42.4, bytes: 1048576, total: 2097152, startedAt: Date.now() - 2000 });

    const parsed = new DownloadProgressManager().parseProgress(lines[0]);
    assert.ok(parsed);
    assert.equal(parsed.percent, 42.4);
    assert.match(parsed.eta, /^\d\d:\d\d$/);

    // Unknown total size must not emit a bogus percentage
    const noTotal = [];
    suno.emitProgress((line) => noTotal.push(line), { percent: 0, bytes: 512, total: 0, startedAt: Date.now() });
    assert.equal(new DownloadProgressManager().parseProgress(noTotal[0]), null);
});
