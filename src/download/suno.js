// src/download/suno.js
// Suno support for /play: resolves suno.com song/playlist links and downloads
// the audio straight from Suno.
//
// Public songs need no Suno login. The public API exposes the media URL, and
// POST /mango/rights returns the AES key/IV wrapped with a short-lived "glt"
// token from that same response - SHA-256(glt) is the AES-GCM unwrapping key.
// The media file itself is AES-CTR encrypted and is decrypted while streaming.
// Non-public songs need SUNO_SESSION_COOKIE (the __session cookie value).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');
const { Readable } = require('stream');
const { finished } = require('stream/promises');

const { SUNO_API_BASE, SUNO_SESSION_COOKIE, DOWNLOAD_TIMEOUT_MS } = require('../config/constants');
const { sanitizeString } = require('../utils/validation');
const { formatDuration } = require('../utils/formatting');
const logger = require('../utils/logger');

const SUNO_HOSTS = new Set(['suno.com', 'www.suno.com', 'suno.ai', 'www.suno.ai']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Share codes of short links (https://suno.com/s/<code>), case-sensitive.
const SHARE_CODE_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const MAX_PLAYLIST_ENTRIES = 100;
const METADATA_TIMEOUT_MS = 20000;
const DOWNLOAD_ATTEMPTS = 2;
const PROGRESS_INTERVAL_MS = 1000;

// Suno serves its API to browsers only; a browser UA keeps the CDN happy.
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

class SunoApiError extends Error {
    constructor(message, status, body = '') {
        super(message);
        this.name = 'SunoApiError';
        this.status = status;
        this.body = body;
    }
}

/**
 * Parses a Suno song/playlist/shortlink URL.
 * @param {string} rawUrl - URL to inspect
 * @returns {{type: 'song'|'playlist'|'short', id: string}|null} Parsed link or null
 */
function parseSunoUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;

    let url;
    try {
        url = new URL(rawUrl.trim());
    } catch {
        return null;
    }
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    if (!SUNO_HOSTS.has(url.hostname.toLowerCase())) return null;

    const match = url.pathname.match(/^\/(song|playlist|s)\/([^/]+)\/?$/i);
    if (!match) return null;

    const type = match[1].toLowerCase();
    const rawId = match[2];

    // Short links keep their case - the share code is case-sensitive.
    if (type === 's') {
        return SHARE_CODE_PATTERN.test(rawId) ? { type: 'short', id: rawId } : null;
    }

    const id = rawId.toLowerCase();
    if (!UUID_PATTERN.test(id)) return null;

    return { type, id };
}

/**
 * Checks whether a URL is a Suno song, playlist or short link.
 * @param {string} url - URL to check
 * @returns {boolean} True for supported Suno links
 */
function isSunoUrl(url) {
    return parseSunoUrl(url) !== null;
}

/**
 * Checks whether a URL is a Suno short link (suno.com/s/<code>).
 * @param {string} url - URL to check
 * @returns {boolean} True for Suno short links
 */
function isSunoShortUrl(url) {
    return parseSunoUrl(url)?.type === 'short';
}

/**
 * Checks whether a URL is a Suno playlist link.
 * @param {string} url - URL to check
 * @returns {boolean} True for Suno playlist links
 */
function isSunoPlaylistUrl(url) {
    return parseSunoUrl(url)?.type === 'playlist';
}

/**
 * Returns the canonical Suno URL (stable cache key, strips tracking params).
 * Short links have no canonical form until they are resolved.
 * @param {string} url - Suno URL
 * @returns {string|null} Canonical URL or null
 */
function canonicalSunoUrl(url) {
    const parsed = parseSunoUrl(url);
    if (!parsed || parsed.type === 'short') return null;
    return `https://suno.com/${parsed.type}/${parsed.id}`;
}

/**
 * Resolves a Suno link to the song/playlist it points to.
 * Short links (suno.com/s/<code>) answer with a redirect to /song|/playlist.
 * @param {string} url - Suno link
 * @param {object} options - { fetchImpl, timeoutMs }
 * @returns {Promise<{type: 'song'|'playlist', id: string}>} Resolved link
 */
async function resolveSunoLink(url, options = {}) {
    const parsed = parseSunoUrl(url);
    if (!parsed) throw new Error('Kein gültiger Suno-Link.');
    if (parsed.type !== 'short') return parsed;

    const fetchImpl = options.fetchImpl || globalThis.fetch;
    if (typeof fetchImpl !== 'function') throw new Error('Kein HTTP-Client verfügbar (Node 18+ erforderlich).');

    const request = {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' }
    };
    if (typeof AbortSignal?.timeout === 'function') request.signal = AbortSignal.timeout(options.timeoutMs || METADATA_TIMEOUT_MS);

    let response;
    try {
        response = await fetchImpl(`https://suno.com/s/${encodeURIComponent(parsed.id)}`, request);
    } catch (error) {
        throw new Error(`Suno-Shortlink konnte nicht aufgelöst werden: ${error.message}`);
    }

    // Some clients follow the redirect despite redirect: "manual".
    const location = response.headers?.get?.('location') || response.url || '';
    try { response.body?.cancel?.(); } catch { /* body already unused */ }

    let resolved = null;
    if (location) {
        try {
            resolved = parseSunoUrl(new URL(location, 'https://suno.com').toString());
        } catch { /* malformed Location header */ }
    }
    if (!resolved || resolved.type === 'short') {
        throw new Error('Suno-Shortlink konnte nicht aufgelöst werden.');
    }

    return resolved;
}

/**
 * Resolves a Suno link to its canonical /song or /playlist URL.
 * @param {string} url - Suno link
 * @param {object} options - Request options
 * @returns {Promise<string>} Canonical URL
 */
async function resolveSunoUrl(url, options = {}) {
    const resolved = await resolveSunoLink(url, options);
    return canonicalSunoUrl(`https://suno.com/${resolved.type}/${resolved.id}`);
}

/**
 * Extracts the session JWT from SUNO_SESSION_COOKIE.
 * Accepts either the bare "value" or a full cookie string containing __session.
 * @param {string} raw - Configured cookie value
 * @returns {string} Token or empty string
 */
function getSessionToken(raw = SUNO_SESSION_COOKIE) {
    const value = String(raw || '').trim();
    if (!value) return '';

    const cookieMatch = value.match(/(?:^|[;\s])__session=([^;]+)/i);
    if (!cookieMatch) return value;

    try {
        return decodeURIComponent(cookieMatch[1]).trim();
    } catch {
        return cookieMatch[1].trim();
    }
}

/**
 * SELECTED MEDIA — the progressive (non-HLS) variant of a clip.
 * @param {object} clip - Suno clip object
 * @returns {{url: string, contentType: string}} Media URL
 */
function selectMediaUrl(clip) {
    const media = Array.isArray(clip?.media_urls) ? clip.media_urls : [];
    const progressive = media.find(m => m && typeof m.url === 'string' && (m.delivery === 'progressive' || !m.delivery));
    if (!progressive) throw new Error('Für diesen Suno-Clip gibt es keine herunterladbare Audiodatei.');

    return { url: assertTrustedMediaUrl(progressive.url), contentType: String(progressive.content_type || '') };
}

/**
 * Rejects media URLs outside Suno's CDN (defense against a tampered API answer).
 * @param {string} rawUrl - Media URL from the API
 * @returns {string} Validated URL
 */
function assertTrustedMediaUrl(rawUrl) {
    let url;
    try {
        url = new URL(rawUrl);
    } catch {
        throw new Error('Suno lieferte eine ungültige Medien-URL.');
    }
    if (url.protocol !== 'https:') throw new Error('Suno lieferte eine unsichere Medien-URL.');

    const host = url.hostname.toLowerCase();
    const trusted = host === 'cloudfront.net' ||
        host.endsWith('.cloudfront.net') ||
        host === 'suno.com' || host.endsWith('.suno.com') ||
        host === 'suno.ai' || host.endsWith('.suno.ai');
    if (!trusted) throw new Error('Suno lieferte eine unerwartete Medien-URL.');

    return url.toString();
}

/**
 * Performs a JSON request against Suno's public API.
 * @param {string} pathname - API path (starting with /)
 * @param {object} options - { method, body, token, fetchImpl, timeoutMs }
 * @returns {Promise<object>} Parsed JSON body
 */
async function requestJson(pathname, options = {}) {
    const { method = 'GET', body, token = '', fetchImpl = globalThis.fetch, timeoutMs = METADATA_TIMEOUT_MS } = options;
    if (typeof fetchImpl !== 'function') throw new Error('Kein HTTP-Client verfügbar (Node 18+ erforderlich).');

    const headers = { 'User-Agent': BROWSER_UA, Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const request = {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    };
    if (typeof AbortSignal?.timeout === 'function') request.signal = AbortSignal.timeout(timeoutMs);

    const response = await fetchImpl(`${SUNO_API_BASE}${pathname}`, request);
    if (!response.ok) {
        let detail = '';
        try { detail = (await response.text()).slice(0, 200); } catch { /* body already consumed */ }
        throw new SunoApiError(`Suno API ${pathname} → HTTP ${response.status}`, response.status, detail);
    }
    return response.json();
}

/**
 * Turns low-level API failures into a message the Discord user can act on.
 * @param {Error} error - Original error
 * @returns {Error} Described error
 */
function describeClipError(error) {
    if (error instanceof SunoApiError && [401, 403, 404].includes(error.status)) {
        const described = new Error('Suno-Song nicht gefunden oder nicht öffentlich. Für private Songs SUNO_SESSION_COOKIE setzen.');
        described.status = error.status;
        return described;
    }
    return error;
}

/**
 * Fetches a clip: public endpoint first, session endpoint as fallback.
 * @param {string} clipId - Clip UUID
 * @param {object} options - Request options
 * @returns {Promise<object>} Clip object
 */
async function fetchClip(clipId, options = {}) {
    const token = options.token ?? getSessionToken();

    try {
        return await requestJson(`/clip/${clipId}`, { ...options, token: '' });
    } catch (error) {
        if (!token) throw describeClipError(error);
        logger.debug(`[SUNO] Public clip lookup failed (${error.status || error.message}), retrying with session cookie`);
    }

    let data;
    try {
        data = await requestJson(`/clips/get_songs_by_ids?ids=${encodeURIComponent(clipId)}`, { ...options, token });
    } catch (error) {
        throw describeClipError(error);
    }

    const clip = Array.isArray(data?.clips) ? data.clips[0] : null;
    if (!clip) throw new Error('Suno hat für diesen Song keine Daten geliefert.');
    return clip;
}

/**
 * Reads the duration of a clip in seconds.
 * @param {object} clip - Clip object
 * @returns {number} Duration in seconds (0 if unknown)
 */
function clipDuration(clip) {
    const raw = clip?.duration ?? clip?.metadata?.duration;
    const seconds = Number(raw);
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
}

/**
 * Reads the title of a clip.
 * @param {object} clip - Clip object
 * @returns {string} Sanitized title
 */
function clipTitle(clip) {
    return sanitizeString(typeof clip?.title === 'string' ? clip.title : '');
}

/**
 * Track info for /play (same shape as yt-dlp's getVideoInfo).
 * @param {string} url - Suno song URL
 * @param {object} options - Request options
 * @returns {Promise<{title: string, duration: string, url: string}>} Track info
 */
async function getSunoTrackInfo(url, options = {}) {
    const parsed = await resolveSunoLink(url, options);
    if (parsed.type !== 'song') throw new Error('Das ist eine Suno-Playlist, kein einzelner Song.');

    const clip = await fetchClip(parsed.id, options);
    const duration = clipDuration(clip);
    return {
        title: clipTitle(clip) || `Suno ${parsed.id.slice(0, 8)}`,
        duration: duration ? formatDuration(duration) : 'unbekannt',
        url: canonicalSunoUrl(`https://suno.com/song/${parsed.id}`)
    };
}

/**
 * Requests the wrapped media key/IV for a clip.
 * @param {string} contentId - Clip UUID
 * @param {object} options - Request options
 * @returns {Promise<object>} Rights response ({key, iv, glt})
 */
async function fetchRights(contentId, options = {}) {
    const token = options.token ?? getSessionToken();
    const body = { content_params: { content_id: contentId, content_type: 'clip' } };

    try {
        return await requestJson('/mango/rights', { ...options, token: '', method: 'POST', body });
    } catch (error) {
        if (!token) throw error;
        return requestJson('/mango/rights', { ...options, token, method: 'POST', body });
    }
}

/**
 * Derives the AES-GCM unwrapping key from a Suno token (SHA-256 digest).
 * @param {string} token - glt or session JWT
 * @returns {Promise<CryptoKey>} Unwrapping key
 */
async function deriveUnwrapKey(token) {
    const subtle = crypto.webcrypto.subtle;
    const digest = await subtle.digest('SHA-256', new TextEncoder().encode(token));
    return subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['decrypt']);
}

/**
 * Unwraps one value: iv(12) || ciphertext || tag, AAD = content id.
 * @param {string} encoded - Base64 value from the rights response
 * @param {CryptoKey} unwrapKey - Derived key
 * @param {string} contentId - Clip UUID (AAD)
 * @returns {Promise<Buffer>} Plain key material
 */
async function unwrapValue(encoded, unwrapKey, contentId) {
    const raw = Buffer.from(String(encoded), 'base64');
    if (raw.length <= 12 + 16) throw new Error('Suno lieferte ein unerwartetes Schlüsselformat.');

    const plain = await crypto.webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: new TextEncoder().encode(contentId) },
        unwrapKey,
        raw.subarray(12)
    );
    return Buffer.from(plain);
}

/**
 * Unwraps the AES-CTR key and IV of a clip.
 * @param {string} contentId - Clip UUID
 * @param {object} rights - Rights response
 * @param {object} options - Request options
 * @returns {Promise<{key: Buffer, iv: Buffer}>} CTR key material
 */
async function resolveMediaKeys(contentId, rights, options = {}) {
    if (typeof rights?.key !== 'string' || typeof rights?.iv !== 'string') {
        throw new Error('Suno hat keine Medienschlüssel geliefert.');
    }

    const candidates = [rights.glt, options.token ?? getSessionToken()]
        .filter(value => typeof value === 'string' && value.trim());

    for (const token of candidates) {
        try {
            const unwrapKey = await deriveUnwrapKey(token);
            const key = await unwrapValue(rights.key, unwrapKey, contentId);
            const iv = await unwrapValue(rights.iv, unwrapKey, contentId);
            if (![16, 32].includes(key.length) || iv.length !== 16) continue;
            return { key, iv };
        } catch {
            // Wrong token for this clip - try the next candidate
        }
    }

    throw new Error('Suno-Medienschlüssel konnten nicht entschlüsselt werden.');
}

/**
 * Formats a yt-dlp compatible progress line so DownloadProgressManager
 * and the existing embeds keep working unchanged.
 * @param {Function} progressCb - Progress callback (line string)
 * @param {object} state - { percent, bytes, total, startedAt }
 */
function emitProgress(progressCb, { percent, bytes, total, startedAt }) {
    if (typeof progressCb !== 'function') return;

    const elapsed = Math.max(0.001, (Date.now() - startedAt) / 1000);
    const speedBytes = bytes / elapsed;
    const mib = value => `${(value / 1048576).toFixed(2)}MiB`;
    const speed = `${(speedBytes / 1048576).toFixed(2)}MiB/s`;

    let line;
    if (total > 0) {
        const remaining = Math.max(0, total - bytes);
        const etaSeconds = speedBytes > 0 ? Math.min(5999, Math.round(remaining / speedBytes)) : 0;
        const eta = `${String(Math.floor(etaSeconds / 60)).padStart(2, '0')}:${String(etaSeconds % 60).padStart(2, '0')}`;
        line = `[download] ${percent.toFixed(1)}% of ${mib(total)} at ${speed} ETA ${eta}`;
    } else {
        line = `[download] ${mib(bytes)} at ${speed}`;
    }

    try { progressCb(line); } catch { /* progress callbacks must never break a download */ }
}

/**
 * Downloads one Suno song and decrypts it into filepath.
 * @param {string} filepath - Destination file path
 * @param {string} url - Suno song URL
 * @param {Function} [progressCb] - Progress callback (yt-dlp style lines)
 * @param {object} [options] - { fetchImpl, timeoutMs, token }
 * @returns {Promise<{filepath: string, stderr: string, mime: string}>} Result
 */
async function downloadSunoTo(filepath, url, progressCb, options = {}) {
    const parsed = await resolveSunoLink(url, options);
    if (parsed.type !== 'song') throw new Error('Das ist eine Suno-Playlist, kein einzelner Song.');

    let lastError = null;
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
        try {
            return await downloadSunoAttempt(filepath, parsed.id, progressCb, options);
        } catch (error) {
            lastError = error;
            if (attempt >= DOWNLOAD_ATTEMPTS) break;
            logger.warn(`[SUNO] Download attempt ${attempt} failed: ${error.message}`);
            await new Promise(resolve => setTimeout(resolve, 750 * attempt));
        }
    }
    throw lastError;
}

/**
 * Single download attempt (metadata, keys, streaming decryption).
 * @param {string} filepath - Destination file path
 * @param {string} clipId - Clip UUID
 * @param {Function} progressCb - Progress callback
 * @param {object} options - Request options
 * @returns {Promise<{filepath: string, stderr: string, mime: string}>} Result
 */
async function downloadSunoAttempt(filepath, clipId, progressCb, options = {}) {
    const fetchImpl = options.fetchImpl || globalThis.fetch;
    const timeoutMs = options.timeoutMs || DOWNLOAD_TIMEOUT_MS;

    const clip = await fetchClip(clipId, options);
    const media = selectMediaUrl(clip);
    const rights = await fetchRights(clipId, options);
    const { key, iv } = await resolveMediaKeys(clipId, rights, options);

    await fs.promises.mkdir(path.dirname(filepath), { recursive: true });

    const partPath = `${filepath}.part`;
    const request = { headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' } };
    if (typeof AbortSignal?.timeout === 'function') request.signal = AbortSignal.timeout(timeoutMs);

    const response = await fetchImpl(media.url, request);
    if (!response.ok || !response.body) throw new Error(`Suno-CDN antwortete mit HTTP ${response.status}.`);

    const total = Number(response.headers.get('content-length')) || 0;
    const decipher = crypto.createDecipheriv(
        key.length === 32 ? 'aes-256-ctr' : 'aes-128-ctr',
        key,
        iv
    );

    const file = fs.createWriteStream(partPath);
    const startedAt = Date.now();
    let received = 0;
    let lastProgress = 0;

    try {
        for await (const chunk of Readable.fromWeb(response.body)) {
            received += chunk.length;
            const plain = decipher.update(chunk);
            if (plain.length && !file.write(plain)) await once(file, 'drain');

            if (total > 0) {
                const now = Date.now();
                const percent = Math.min(99.9, (received / total) * 100);
                if (now - lastProgress >= PROGRESS_INTERVAL_MS || received >= total) {
                    lastProgress = now;
                    emitProgress(progressCb, { percent, bytes: received, total, startedAt });
                }
            }
        }

        const tail = decipher.final();
        if (tail.length) file.write(tail);
        file.end();
        await finished(file);

        if (total > 0 && received !== total) {
            logger.warn(`[SUNO] Size mismatch for ${clipId}: received ${received} of ${total} bytes`);
        }

        await fs.promises.rename(partPath, filepath);
        emitProgress(progressCb, { percent: 100, bytes: received, total: total || received, startedAt });
        logger.info(`[SUNO] Downloaded ${clipId} (${(received / 1048576).toFixed(1)} MB, ${media.contentType || 'audio'})`);

        return { filepath, stderr: '', mime: media.contentType };
    } catch (error) {
        file.destroy();
        await fs.promises.unlink(partPath).catch(() => { });
        throw error;
    }
}

/**
 * Lists the songs of a Suno playlist.
 * @param {string} url - Suno playlist URL
 * @param {object} options - Request options
 * @returns {Promise<{playlistTitle: string, entries: Array<object>}>} Playlist
 */
async function getSunoPlaylistEntries(url, options = {}) {
    const parsed = await resolveSunoLink(url, options);
    if (parsed.type !== 'playlist') throw new Error('Kein gültiger Suno-Playlist-Link.');

    const entries = [];
    const seen = new Set();
    let playlistTitle = 'Suno-Playlist';
    let total = 0;

    for (let page = 1; page <= 100 && entries.length < MAX_PLAYLIST_ENTRIES; page++) {
        const data = await requestJson(`/playlist/${parsed.id}?page=${page}`, options);
        if (!data || typeof data !== 'object') throw new Error('Suno hat keine gültige Playlist geliefert.');

        const name = sanitizeString(typeof data.name === 'string' ? data.name : '');
        if (name) playlistTitle = name;
        total = Number(data.num_total_results ?? data.song_count) || total;

        const clips = Array.isArray(data.playlist_clips) ? data.playlist_clips : [];
        let added = 0;
        for (const item of clips) {
            const clip = item && typeof item === 'object' && item.clip && typeof item.clip === 'object' ? item.clip : item;
            const id = typeof clip?.id === 'string' ? clip.id.toLowerCase() : '';
            if (!UUID_PATTERN.test(id) || seen.has(id)) continue;

            seen.add(id);
            added++;
            const duration = clipDuration(clip);
            entries.push({
                url: `https://suno.com/song/${id}`,
                title: clipTitle(clip) || 'Unbekannt',
                duration: duration ? formatDuration(duration) : null,
                thumbnail: typeof clip.image_url === 'string' ? clip.image_url : null
            });
            if (entries.length >= MAX_PLAYLIST_ENTRIES) break;
        }

        if (!added) break;
        if (total > 0 && entries.length >= total) break;
    }

    if (!entries.length) throw new Error('Diese Suno-Playlist enthält keine abrufbaren Songs.');
    return { playlistTitle, entries };
}

module.exports = {
    isSunoUrl,
    isSunoPlaylistUrl,
    isSunoShortUrl,
    parseSunoUrl,
    canonicalSunoUrl,
    resolveSunoLink,
    resolveSunoUrl,
    getSessionToken,
    getSunoTrackInfo,
    getSunoPlaylistEntries,
    downloadSunoTo,
    // exported for tests
    fetchClip,
    fetchRights,
    resolveMediaKeys,
    selectMediaUrl,
    emitProgress
};
