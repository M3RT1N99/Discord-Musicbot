# 🎵 Discord Musicbot

A self-hosted Discord music bot powered by yt-dlp with slash commands and Docker support.

## Features

- **Multi-Platform** — YouTube, SoundCloud, Bandcamp, Twitch, Vimeo, **Suno** (songs and playlists) and [all yt-dlp sites](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md)
- **Suno without login** — public Suno songs/playlists are fetched and decrypted directly; only private songs need a `SUNO_SESSION_COOKIE`
- **Search & Select** — `/play <query>` shows 10 results, `/select <nr>` picks one
- **Playlist Support** — YouTube playlists with background downloading and progress display
- **Now Playing UI** — Interactive embed with ⏮️⏯️⏭️🔉🔊 buttons
- **Audio Cache** — LRU file cache with configurable size, persisted to disk
- **Local Music Library** — `/playlocalmusic` queues a folder of your own music library (folder picker with autocomplete)
- **Repeat & Shuffle** — Song loop, queue loop, shuffle mode
- **Rate Limiting** — 10 downloads/user/minute
- **Graceful Shutdown** — Clean voice disconnects on container stop

## Setup

### 1. Create a Bot Token

1. Go to [Discord Developer Portal](https://discord.com/developers/applications) → New Application
2. Create a Bot → copy the token
3. OAuth2 → URL Generator: Scopes `bot` + `applications.commands`, Permissions: `Connect`, `Speak`, `Send Messages`
4. Invite the bot to your server

### 2. Configure

```bash
cp .env.example .env
```

Edit `.env` — at minimum set `TOKEN`:

```env
TOKEN=your_bot_token
MAX_CACHE=200
DOWNLOAD_TIMEOUT_SEC=120
LOG_LEVEL=info
DOWNLOAD_HOST_PATH=./downloads
LOCAL_MUSIC_HOST_PATH=./music
```

### 3. Run (Docker)

```bash
docker compose up -d --build
```

View logs:
```bash
docker compose logs -f musicbot
```

yt-dlp is automatically updated on every container start and checked every 6 hours.

## Commands

| Command | Description |
|---------|-------------|
| `/play <query/url>` | Play a song, playlist or start a search (YouTube, Suno, …) |
| `/select <1-10>` | Pick a search result |
| `/pause` | Pause playback |
| `/resume` | Resume playback |
| `/skip` | Skip current song |
| `/stop` | Stop playback and clear queue |
| `/queue` | Show current queue |
| `/volume <0-100>` | Set volume |
| `/shuffle` | Toggle shuffle mode |
| `/repeatsingle` | Repeat current song |
| `/repeat` | Repeat entire queue |
| `/playcache` | Play all cached songs |
| `/playlocalmusic <ordner>` | Play all audio files of a library folder (incl. subfolders); the folder list autocompletes while typing |
| `/leave` | Disconnect bot from voice |
| `/debug` | Show debug info |
| `/clearcache` | Clear audio cache (Admin) |
| `/refresh` | Re-register slash commands (Admin) |

## Suno

`/play https://suno.com/song/<id>` and `/play https://suno.com/playlist/<id>` work like any other link:

- **No login needed** for public songs: the bot reads the public clip metadata, unwraps the AES key from Suno's rights endpoint (anonymous, short-lived `glt` token) and decrypts the streamed AES-CTR audio into `song_<timestamp>_<8hex>.m4a`.
- **Short share links** (`https://suno.com/s/<code>`) are resolved to the song or playlist they point to.
- **Private songs** need `SUNO_SESSION_COOKIE` (see `.env.example`).
- Playback uses the same cache and the same ffmpeg pipeline as every other track (Opus in MP4).

## Architecture

```
src/
├── index.js                 # Entry point: services, gateway events, interaction routing
├── commands/
│   ├── commandHandlers.js   # Barrel: all interaction handlers index.js routes to
│   ├── definitions.js       # Slash command definitions
│   ├── registration.js      # Guild-scoped command registration (REST)
│   ├── play.js              # /play, /select, search result picker
│   ├── playlistChoice.js    # "Song or playlist?" buttons
│   ├── pendingChoices.js    # Pending song/playlist choices
│   ├── playlistIntake.js    # Playlist → queue (first track now, rest in background)
│   ├── singleTrack.js       # Single URL → queue (cache hit or download)
│   ├── queueSession.js      # Join voice + create the guild queue
│   ├── playback.js          # pause/resume/skip/stop/queue/volume/leave/shuffle/repeat
│   ├── nowPlayingButtons.js # Now Playing card buttons
│   ├── library.js           # /playcache, /playlocalmusic (+ folder autocomplete)
│   └── maintenance.js       # /test, /debug, /refresh, /clearcache
├── queue/
│   ├── QueueManager.js      # Queue & playback engine (ffmpeg PCM buffering)
│   └── queueOps.js          # Small queue helpers (limit count, volume, shuffle)
├── download/
│   ├── ytdlp.js             # yt-dlp wrapper (+ bundled plugins via --plugin-dirs)
│   ├── mediaSource.js       # Picks yt-dlp or the Suno downloader for a URL
│   ├── suno.js              # Suno: public API, AES key unwrap, AES-CTR media
│   ├── downloadPaths.js     # Download file naming contract
│   ├── BackgroundDownloader.js
│   ├── ProgressManager.js
│   └── RateLimiter.js
├── cache/
│   ├── AudioCache.js        # LRU file cache
│   └── SearchCache.js
├── library/
│   └── LocalMusicLibrary.js # Folder index of the local music library (cached scan)
├── ui/
│   └── messages.js          # All embeds, cards and components
├── voice/
│   └── VoiceManager.js      # Voice join with retry
├── runtime/
│   ├── statusFiles.js       # Heartbeat/active-queue files for healthcheck + updater
│   └── shutdown.js          # Graceful SIGTERM/SIGINT shutdown
├── utils/
│   ├── validation.js        # URL/input security
│   ├── urlCleaner.js         # YouTube URL parsing
│   ├── formatting.js
│   └── logger.js             # Winston logger
└── config/
    └── constants.js          # All configuration values
ytdlp-plugins/                # yt-dlp plugins (fixed Audiomack extractor)
test/                         # node:test suites (npm test), run fully offline
```

## Security

- URL validation against SSRF (localhost, private IPs, `file://`)
- Shell injection prevented (`shell: false` on all spawns)
- Input sanitization for all user inputs
- Per-user rate limiting
- yt-dlp runs with `nice -n 19` (low CPU priority)

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `TOKEN` | — | Discord bot token **(required)** |
| `MAX_CACHE` | `200` | Max number of cached audio files |
| `DOWNLOAD_TIMEOUT_SEC` | `120` | Download timeout in seconds |
| `SEARCH_TIMEOUT_SEC` | `30` | Search timeout in seconds |
| `LOG_LEVEL` | `info` | Log level (`debug`, `info`, `warn`, `error`) |
| `DOWNLOAD_HOST_PATH` | `./downloads` | Host path for audio cache |
| `LOCAL_MUSIC_HOST_PATH` | `./music` | Host path of your music library, mounted read-only for `/playlocalmusic` (every subfolder with audio files is selectable) |
| `LOCAL_MUSIC_DIR` | `/music` | Container/local path of the music library read by `/playlocalmusic` |
| `SUNO_SESSION_COOKIE` | — | Optional. `__session` cookie of suno.com, only needed for **private** Suno songs. Public songs/playlists work without it |
| `SUNO_API_BASE` | `https://studio-api.prod.suno.com/api` | Optional. Suno API base URL |
| `LOGS_HOST_PATH` | `./logs` | Host path for log files |

## License

MIT
