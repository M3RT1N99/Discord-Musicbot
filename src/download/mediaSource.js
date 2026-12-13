// src/download/mediaSource.js
// Picks the downloader for a URL: yt-dlp for every supported site, the Suno
// module for suno.com song and playlist links.

const ytdlp = require('./ytdlp');
const suno = require('./suno');

/**
 * Fetches title/duration for a URL, regardless of the source platform.
 * @param {string} url - Media or Suno URL
 * @returns {Promise<{title: string, duration: string, url: string}>} Track info
 */
async function getTrackInfo(url) {
    return suno.isSunoUrl(url) ? suno.getSunoTrackInfo(url) : ytdlp.getVideoInfo(url);
}

/**
 * Downloads a URL into filepath.
 * @param {string} filepath - Destination file path
 * @param {string} url - Media or Suno URL
 * @param {Function} [progressCb] - Progress callback (yt-dlp style lines)
 * @returns {Promise<object>} Download result
 */
function downloadTrackTo(filepath, url, progressCb) {
    return suno.isSunoUrl(url)
        ? suno.downloadSunoTo(filepath, url, progressCb)
        : ytdlp.downloadSingleTo(filepath, url, progressCb);
}

/**
 * Loads playlist entries for YouTube/yt-dlp playlists and Suno playlists.
 * @param {string} url - Playlist URL
 * @returns {Promise<{playlistTitle: string, entries: Array<object>}>} Playlist
 */
async function getPlaylistEntries(url) {
    return suno.isSunoPlaylistUrl(url) ? suno.getSunoPlaylistEntries(url) : ytdlp.getPlaylistEntries(url);
}

/**
 * File extension used for a freshly downloaded track. Suno always delivers
 * MP4/Opus audio, everything else is converted to Opus by yt-dlp.
 * @param {string} url - Media or Suno URL
 * @returns {string} Extension without a dot
 */
function trackFileExtension(url) {
    return suno.isSunoUrl(url) ? 'm4a' : 'opus';
}

module.exports = {
    getTrackInfo,
    downloadTrackTo,
    getPlaylistEntries,
    trackFileExtension,
    isSunoPlaylistUrl: suno.isSunoPlaylistUrl,
    isSunoShortUrl: suno.isSunoShortUrl,
    resolveSunoUrl: suno.resolveSunoUrl,
    canonicalSunoUrl: suno.canonicalSunoUrl
};
