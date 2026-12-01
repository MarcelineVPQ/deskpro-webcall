# Changelog

## [Unreleased]

### Added
- Phase 2: two-party WebRTC call at the GitHub Pages root (Desk Pro <-> laptop). Room ID join,
  local and remote video, mute/unmute, hang up, connection/ICE status, diagnostics panel
  (selected candidate pair, RTT, codecs, resolution/fps, bitrate, loss, jitter) and event log.
- Serverless signaling through an ntfy-compatible relay (default ntfy.sh): room-derived topic,
  AES-GCM encrypted, compressed and chunked messages, glare-free non-trickle offer/answer.
- URL options: `room`, `signal`, `stun`, `turn`/`user`/`pass`.
- `tests/run-e2e.sh`: two headless Firefox sessions call each other (local relay or ntfy.sh).
- Camera/mic check page (`check.html`), confirmed working on a Cisco Desk Pro.
- `scripts/make-cert.sh` for a local CA and server certificate.

### Changed
- `server.js` is now an optional self-hosted relay speaking the ntfy subset the page uses,
  and serves the page itself.

### Removed
- The earlier `public/` client and its custom signaling protocol (replaced by the root page).
