'use strict';
// BackgroundDownloader playlist progress: counts only the playlist's own remote tracks.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'musicbot-bg-'));
process.env.DOWNLOAD_DIR = TMP;
process.env.LOG_DIR = TMP;
process.env.LOG_LEVEL = 'error';

const BackgroundDownloader = require('../src/download/BackgroundDownloader');
const { playlistProgressEmbed } = require('../src/ui/messages');

const wire = (value) => JSON.parse(JSON.stringify(value));

test('playlist progress ignores local library tracks that share the playlist title', () => {
    const edits = [];
    const queue = {
        playlistProgressMsg: { edit: async (payload) => { edits.push(payload); } },
        lastProgressUpdate: 0,
        songs: [
            { title: 'Eins', url: 'https://example.com/1', playlistTitle: 'Worship', filepath: path.join(TMP, '1.opus') },
            { title: 'Zwei', url: 'https://example.com/2', playlistTitle: 'Worship', filepath: null },
            { title: 'Lokal 1', url: null, playlistTitle: 'Worship', filepath: '/music/Worship/a.mp3', isLocalFile: true },
            { title: 'Lokal 2', url: null, playlistTitle: 'Worship', filepath: '/music/Worship/b.mp3', isLocalFile: true },
            { title: 'Andere', url: 'https://example.com/3', playlistTitle: 'Other', filepath: path.join(TMP, '3.opus') }
        ]
    };
    const downloader = new BackgroundDownloader({}, () => new Map([['g1', queue]]));

    downloader.updatePlaylistProgress('g1', queue.songs[1], 100);

    assert.equal(edits.length, 1);
    assert.deepEqual(wire(edits[0]), wire({
        embeds: [playlistProgressEmbed({ playlistTitle: 'Worship', trackTitle: 'Zwei', percent: 100, speed: undefined, downloaded: 1, total: 2 })]
    }));
});
