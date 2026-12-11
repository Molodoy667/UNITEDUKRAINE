# United Music on Vercel Hobby

The existing GitHub repository is `Molodoy667/UNITEDUKRAINE`, linked to Vercel
project `molodoy667s-projects/unitedukraine`. The production branch is `main`.
This adapter preserves the game's existing Music.js interface and BASS calls.

Production acceptance on 2026-12-11: `united-rp.com.ua` served the shared game
catalog, local search, authenticated playlists/history, session denial and the
complete 162.9-second CC-BY recording through the installed BASS 2.4.17.0 DLL
(silent output device; final playback position 162.9518 seconds). This does not
replace an in-game GTA/Android test after the operator restarts the server.

Music routes reuse `api/site.js`; no thirteenth API function is added.
The new catalog uses `music_catalog_tracks`; production's existing `music_tracks`
belongs to the legacy player and is left untouched. Migrations 018/019 had not been
applied to production when this collision was discovered and corrected.

- `/music/catalog/<game-session>/<catalog-path>` uses the existing MySQL catalog.
- `/music/stream/<stream-ticket>.mp3` resolves a fresh permitted source and either
  forwards progressive MP3 bytes or converts unencrypted HLS to MP3 in memory.

After validating a stream ticket, Vercel flushes HTTP headers before provider/DB
work. This fixes the observed BASS default five-second connection timeout without
changing BASS settings or adding audio. The measured first response fell from
6334ms to327ms. Subsequent failures close the stream; the existing native failure
event handles unavailable audio. Standalone mode retains its MP3 redirect behavior.

The function has a 300-second Vercel limit. Its own deadline is 280 seconds and
FFmpeg is limited to 270 seconds of processing time. These are wall-clock limits,
not a guarantee about track duration or concurrent audience capacity. A live
preview test is required before enabling the game. Audio is never saved to disk.
The scheduled importer runs once daily on Hobby (03:00 UTC, approximate timing).
It requires `MUSIC_ENABLED=1`, `MUSIC_IMPORT_ENABLED=1`, and a private `CRON_SECRET`
of at least 32 characters. Until enabled it cannot access the database/provider.
Each run refreshes at most five operator-approved references, within the shared
daily credit budget. Preview deployments do not run Vercel cron jobs.

For the existing Pawn bridge, set `catalog_base=https://<production-domain>/music/catalog/`
and `gateway_base=https://<production-domain>/music/` in `united_music.cfg` after
schema and backend activation. Keep the trailing slashes. Never put provider keys
or Preview protection bypass credentials in the game configuration.

## Backend environment

Keep all values server-side, without `VITE_` prefixes:

- `MUSIC_ENABLED=1` enables authenticated catalog/stream routes.
- `ZPI_API_KEY` is the provider secret; never commit it or expose it to the game.
- Existing `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` select the
  game's database, which must be reachable from Vercel.
- `MUSIC_DAILY_ZAP_BUDGET` defaults to 100 and is enforced transactionally in DB.
- `MUSIC_SCHEMA_ENABLED=1` permits migrations 018/019 during the existing deploy
  migration step. Leave unset until a database backup and deployment are ready.

Disabled deployments skip downloading FFmpeg and applying music migrations.
Enabled builds fetch the Linux LGPL archive pinned in `config/music-ffmpeg.json`,
verify SHA-256, extract only the binary, and package it as a function resource.
The archive and binary remain outside Git. The source release and verification
digest are recorded in `vendor/music-ffmpeg/provenance.json`.

## Preview-only native playback diagnostic

For a single fixed, declared CC-BY SoundCloud recording (993481291), without
accessing the production database, set deployment-only values:

- `MUSIC_PROBE_ENABLED=1` at build and runtime.
- `MUSIC_PROBE_TOKEN`: a randomly generated 48–64 hex capability.
- `MUSIC_PROBE_EXPIRES_AT`: Unix milliseconds, no more than one hour ahead.
- `ZPI_API_KEY` at runtime only.

Call `/api/site?scope=music&musicProbe=<capability>` using the native BASS probe.
GET can spend two Zap credits (metadata and stream resolution); HEAD spends none.
Treat the capability as a temporary secret. Do not publish its URL or enable the
diagnostic in production. Expired/missing capabilities fail closed. The diagnostic
does not establish playlist, game session, production DB, or Android compatibility.
An explicit Preview probe build skips the site's database migration step. Ordinary
and production builds retain that step; production rejects the diagnostic route.

## Checks

```
npm run build
node --test --test-isolation=none tests/music-provider.test.mjs tests/music-gateway.test.mjs tests/music-service.test.mjs tests/music-vercel.test.mjs
```

Record the actual preview build result, complete BASS playback position, native
error code if any, and provider usage delta. A passing local test alone does not
prove that Vercel can execute FFmpeg or stream the complete recording.

References: https://vercel.com/docs/functions/limitations and
https://vercel.com/docs/functions/configuring-functions/duration.
