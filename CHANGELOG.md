# Changelog

## [Unreleased]

### Fixed
- "Failed to fetch" from the relay health check is no longer always reported as a blocked network: a no-CORS
  request now tells a blocked network apart from responses the browser discards (CORS).
- Desk Pro stuck on "signaling reconnecting": when the event stream never connects, the page checks the
  relay's health and falls back to HTTP polling (or reports the relay as blocked on screen).
- The Desk Pro could not signal through ntfy.sh. Measured cause: its WebEngine (Chromium 134) refuses every
  request from a page to another site, while it opens the same URLs as pages. The work-laptop relay serves the
  page itself, so all requests stay on one site. The check page and the call page now say exactly this.
  (An earlier guess, missing `CompressionStream('deflate-raw')` support, was wrong: Chromium 134 supports it.
  Signaling stays uncompressed.)

### Added
- `check.html` is now a full device check: camera/mic plus relay tests (normal vs no-CORS requests, publish,
  polling, event stream, WebSocket, end-to-end delivery), browser version and a plain-language verdict.
- Relay on the work laptop: `start-relay.cmd` (Windows double-click) and automatic certificates.
  `server.js` creates a local CA once and re-issues the server certificate whenever the machine's IPs change,
  so the CA is uploaded to the Desk Pro only once. It prints the check/call URLs on start.
- `scripts/make-cert.js`: pure-Node CA and server certificate generator (no openssl needed).
- `?transport=poll`; `server.js` gains `/v1/health` and `/<topic>/json?poll=1&since=` plus `--break-sse` for tests.
- `tests/run-e2e.sh poll|fallback` modes.
- Relay delivery check (own message echoed back), with an on-screen error when signaling is not delivering.
- Room code shown on both screens; room IDs are case-insensitive.
- Hello re-announced with backoff while alone in the room.
- Version label and cache-busting asset URLs; on-screen warning when the two sides run different versions.
- Phase 2: two-party WebRTC call at the GitHub Pages root (Desk Pro <-> laptop). Room ID join,
  local and remote video, mute/unmute, hang up, connection/ICE status, diagnostics panel
  (selected candidate pair, RTT, codecs, resolution/fps, bitrate, loss, jitter) and event log.
- Serverless signaling through an ntfy-compatible relay (default ntfy.sh): room-derived topic,
  AES-GCM encrypted, chunked messages, glare-free non-trickle offer/answer.
- URL options: `room`, `signal`, `stun`, `turn`/`user`/`pass`.
- `tests/run-e2e.sh`: two headless Firefox sessions call each other (local relay or ntfy.sh).
- Camera/mic check page (`check.html`), confirmed working on a Cisco Desk Pro.
- `scripts/make-cert.sh` for a local CA and server certificate.

### Changed
- `scripts/make-cert.sh` replaced by `scripts/make-cert.js`; the test runner uses it too.
- `server.js` is now an optional self-hosted relay speaking the ntfy subset the page uses,
  and serves the page itself.

### Removed
- The earlier `public/` client and its custom signaling protocol (replaced by the root page).
