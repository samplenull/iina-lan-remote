# IINA LAN Remote 0.1.0

A minimal browser remote for IINA, for use on a trusted home network. No external
services, npm packages, iOS app or account are required at runtime.

## Install (macOS)

1. Build the package by running `python3 build.py` from the repository root.
   Make sure IINA's plugin system is enabled. Open the resulting .iinaplgz archive with
   IINA and accept the file-system and network-request permissions. The package
   is built for the plugin API documented by IINA in December 2026.
2. Python 3 must be available at /opt/homebrew/bin/python3,
   /usr/local/bin/python3 or /usr/bin/python3. If unsure, run
   `python3 --version` in Terminal. If Apple's shim prompts for Command Line
   Tools, install Python with Homebrew instead (if available).
3. Completely quit and launch IINA, then open a video. The global plugin
   automatically launches the HTTP helper. IINA's Plugins menu also has
   Open LAN Remote and Start LAN Remote.
4. On Terminal, print the URL with:

       printf 'http://%s.local:8765/\n' "$(scutil --get LocalHostName)"

5. On the iPhone, connected to the same LAN, open that URL with Safari. If
   Bonjour/mDNS fails, use the Mac's LAN IPv4 address instead (same port).
   In Safari, Share → Add to Home Screen. Allow local network access and
   incoming connections if macOS asks. Keep IINA running.

## Features

- Playback state, play/pause, seek slider, ±10 seconds.
- Previous/next playlist item.
- Volume slider and mute.
- Audio track and subtitle picker; subtitles can be disabled.
- Automatic retry and disabled controls when disconnected or no video is open.
- The last focused or newly loaded IINA window is controlled. No window picker yet.
- Home-screen icon; no service worker, no internet assets.

## Architecture

IINA's JavaScript plugin API exposes playback commands and a WebSocket listener,
but no general HTTP listener for serving the HTML page. The global plugin launches
a tiny standard-library Python HTTP helper with `iina.utils.exec`. The helper
serves the page and queues fixed commands. IINA long-polls the helper on loopback,
routes each command to the selected player via `iina.global.postMessage`, and
returns the result. The browser polls only while visible. There is one LAN port
(8765), no Node runtime or extra WebSocket port. The helper exits when its IINA
parent disappears or the internal poll stops for 30 seconds. The helper's
internal bridge key is generated on startup and never sent to the browser.

Security: the HTTP server binds IPv4 and accepts private, loopback, and link-local
IPv4 clients only; Host and Origin checks plus a custom request header prevent
ordinary cross-origin browser requests and arbitrary DNS names. There is no
browser authentication or HTTPS. Anyone on an allowed local network can control
playback. Do not expose port 8765 via port forwarding or a public tunnel. No raw
mpv commands, file-opening endpoint, or directory access are exposed.

## Build / test

    python3 build.py
    node tests/integration.cjs

The build packs the plugin with Info.json at archive root, and embeds the Python
and HTML source into assets.js so IINA does not need an absolute plugin path.
The integration test launches the real HTTP helper and both plugin scripts using
a mocked IINA API, verifies every command, out-of-date media sessions, rejection
of invalid/cross-origin commands, HTML delivery, icon and player close. It does
not exercise the native macOS IINA API or Safari layout.

No third-party runtime dependencies. For development, edit src/ and rebuild.
For a real macOS smoke test: start IINA, open a video, check the URL from Mac
first, then from iPhone, then try each command. IINA plugin log has startup
diagnostics. If the port is unavailable, close IINA fully, wait up to 30 seconds,
then reopen. Reloading the plugin without quitting IINA may leave an old helper
for up to 30 seconds.
