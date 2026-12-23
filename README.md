# IINA LAN Remote

A minimal browser remote for IINA, for use on a trusted home network. No external
services, npm packages, iOS app or account are required at runtime.

## Install (macOS)

1. Enable IINA's plugin system, open Settings → Plugins, and install from GitHub using
   `https://github.com/samplenull/iina-lan-remote`. Alternatively, install the
   .iinaplgz package from [Releases](https://github.com/samplenull/iina-lan-remote/releases).
   Accept the file-system permission. If upgrading the original
   experimental 0.1.0, reinstall once so IINA records the GitHub update metadata.
2. Python 3 must be available at /opt/homebrew/bin/python3,
   /usr/local/bin/python3 or /usr/bin/python3. If unsure, run
   `python3 --version` in Terminal. If Apple's shim prompts for Command Line
   Tools, install Python with Homebrew instead (if available).
3. Completely quit and launch IINA, then open a video. The global plugin
   automatically launches the HTTP helper. IINA's Plugins menu also has
   Open LAN Remote and Start LAN Remote.
4. On Terminal, print the URL with:

       printf 'http://%s.local:8989/\n' "$(scutil --get LocalHostName)"

5. On the iPhone, connected to the same LAN, open that URL with Safari. If
   Bonjour/mDNS fails, use the Mac's LAN IPv4 address instead (same port).
   In Safari, Share → Add to Home Screen. Allow local network access and
   incoming connections if macOS asks. Keep IINA running.

**Upgrading from 0.1.9 or earlier:** the LAN port changed from 8765 to 8989.
Reopen the remote at the new address and recreate any iPhone Home Screen shortcut.

## Features

- Playback state, play/pause, seek slider, ±10 seconds.
- Previous/next playlist item.
- Fullscreen toggle for the selected Mac player window, with live state synchronization.
- Opening or returning to the remote and issuing playback commands renew a 30-minute display-awake lease through macOS `caffeinate -d`. Background polling and previews never renew it; the assertion ends on timeout or helper shutdown. It does not unlock a locked Mac.
- Full-width volume slider (uses IINA's configured maximum) and mute.
- Audio track and subtitle picker; subtitles can be disabled.
- Automatic retry and disabled controls when disconnected or no video is open.
- Select an IINA player window when more than one is open. Automatic mode prioritizes windows that are playing, keeps the current window when several are playing or all are paused, and falls back to the last focused eligible window. Explicitly selecting a window pins it until Automatic is chosen again or that window closes. Manual selection is remembered by the browser. Commands never fall back to a different window.
- Home-screen icon; no service worker, no internet assets.
- Small current video frame scaled to fit the available space above the filename, preserving its aspect ratio, refreshed at most every three seconds while visible and moving. Captured by mpv on demand, resized to 640px using macOS sips, then deleted. No streaming or changes to screenshot preferences.

## Architecture

IINA's JavaScript plugin API exposes playback commands but no general HTTP
listener for serving the HTML page. The global plugin launches a tiny
standard-library Python HTTP helper with `iina.utils.exec`. The helper serves
the page and exchanges commands and replies with a selected player through
atomic JSON files in the plugin's temporary directory. Separate command and background mailboxes prioritize playback controls. The player checks commands every 100 ms; track metadata is cached for 10 seconds and window/playlist details for 3 seconds, invalidated by relevant commands or media changes. Preview capture is opportunistic and yields to commands. The web controls optimistically update on input and reconcile with authoritative player state. There are no
`iina.http` calls or messages between JavaScript contexts. The player polls its
mailbox on its own IINA timer while media is loading or loaded. This avoids the
asynchronous JS-context bridge used by the experimental 0.1.1, which crashed
in JavaScriptCore on one macOS 27.3 installation (the precise upstream cause
is not proven). The browser polls only while visible. There is one LAN port
(8989), no Node runtime or extra WebSocket port. The helper exits when its
IINA parent disappears or its server lease expires after 15 seconds.

Security: the HTTP server binds IPv4 and accepts private, loopback, and link-local
IPv4 clients only; Host and Origin checks plus a custom request header prevent
ordinary cross-origin browser requests and arbitrary DNS names. There is no
browser authentication or HTTPS. Anyone on an allowed local network can control
playback. Do not expose port 8989 via port forwarding or a public tunnel. No raw
mpv commands, file-opening endpoint, or directory access are exposed.

## Build / test

    python3 build.py
    python3 -m unittest discover -s tests -p "test_*.py"
    node tests/integration.cjs

The build packs the plugin with Info.json at archive root, and embeds the Python
and HTML source into src/assets.js so IINA does not need an absolute plugin path.
The generated assets file is committed intentionally: this lets IINA install
directly from the repository if no release package is available.
The integration test launches the real HTTP helper and both plugin scripts using
a mocked IINA API, verifies every command, out-of-date media sessions, rejection
of invalid/cross-origin commands, HTML delivery, icon, and routing and automatic/manual playback priority across simulated player contexts. It does
not exercise the native macOS IINA API or Safari layout. Multiple player windows within one IINA application process are the intended use; separately launched application processes are not tested.

No third-party runtime dependencies. For development, edit src/ and rebuild.
For a real macOS smoke test: start IINA, open a video, check the URL from Mac
first, then from iPhone, then try each command. IINA plugin log has startup
diagnostics. If the port is unavailable, close IINA fully, wait up to 15 seconds,
then reopen. Reloading the plugin without quitting IINA may leave an old helper
for up to 15 seconds.

## Publishing updates

The root `Info.json` is the only version manifest. Increment both its
`version` and monotonically increasing integer `ghVersion` for each release.
After changing source files, run `python3 build.py` and commit the regenerated
`src/assets.js` along with the source. Push to `main`.

The Release workflow runs on manifest changes in main (or can be run manually),
builds the archive, validates that generated assets match the committed file,
runs the integration tests, and publishes `v<version>` with the .iinaplgz asset.
Existing versions are not overwritten. IINA checks the root manifest for new
versions and downloads the package from the latest GitHub Release.
Allow the workflow to finish before updating a client.
