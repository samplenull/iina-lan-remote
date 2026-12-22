const { core, mpv, playlist, event, file, console, utils } = iina;
const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const prefix = "@tmp/lanremote-player-" + id;
let generation = 0, ready = false, registered = false, timer, lastRequest = "", focused = 0, lastLease = 0;
let mediaTitle = "", playing = false, lastPlaybackCheck = 0;
function isPlaying() {
  try { return ready && !mpv.getFlag("idle-active") && !mpv.getFlag("pause"); }
  catch (_) { return false; }
}
function register(preferred) {
  if (!registered) return;
  if (preferred || !focused) focused = Date.now();
  playing = isPlaying();
  lastPlaybackCheck = Date.now();
  file.write(prefix + ".lease.json", JSON.stringify({ focused, title: mediaTitle, loading: !ready, playing }));
  lastLease = Date.now();
}
function ensureTimer() {
  if (!timer) timer = setInterval(tick, 250);
}
function stop() {
  ready = false;
  registered = false;
  mediaTitle = "";
  if (timer) { clearInterval(timer); timer = null; }
  if (file.exists(prefix + ".lease.json")) file.delete(prefix + ".lease.json");
}
event.on("iina.window-main.changed", active => {
  if (active) { focused = Date.now(); register(true); }
});
event.on("iina.file-started", () => {
  generation++;
  ready = false;
  registered = true;
  mediaTitle = "";
  register(false);
  ensureTimer();
});
event.on("iina.file-loaded", () => {
  generation++;
  ready = true;
  registered = true;
  mediaTitle = String(mpv.getString("media-title") || "");
  register(false);
  ensureTimer();
});
event.on("iina.window-will-close", stop);
const number = (name, fallback = 0) => {
  try { const n = mpv.getNumber(name); return Number.isFinite(n) ? n : fallback; }
  catch (_) { return fallback; }
};
function state() {
  if (!ready || mpv.getFlag("idle-active")) return { active: false };
  const title = mpv.getString("media-title");
  if (!title) return { active: false };
  const tracks = [];
  // Use scalar properties rather than native mpv node objects.
  const trackCount = Math.min(256, Math.max(0, number("track-list/count")));
  for (let i = 0; i < trackCount; i++) {
    const prefix = "track-list/" + i + "/";
    const type = mpv.getString(prefix + "type");
    if (type !== "audio" && type !== "sub") continue;
    tracks.push({ id: number(prefix + "id"), type, title: mpv.getString(prefix + "title") || "",
      lang: mpv.getString(prefix + "lang") || "", codec: mpv.getString(prefix + "codec") || "" });
  }
  const pos = number("playlist-pos", -1), count = number("playlist-count");
  return {
    active: true, session: id + ":" + generation, title: String(title),
    position: number("time-pos"), duration: number("duration"),
    seekable: mpv.getFlag("seekable"), paused: mpv.getFlag("pause"),
    fullscreen: core.window.fullscreen === true,
    volume: number("volume"), maxVolume: Math.max(100, number("volume-max", 100)),
    muted: mpv.getFlag("mute"), tracks: tracks,
    audio: Number(mpv.getString("aid")) || 0, subtitle: Number(mpv.getString("sid")) || 0,
    previous: pos > 0, next: pos >= 0 && pos + 1 < count
  };
}
function execute(request) {
  const s = state();
  if (request.action === "state") return { state: s };
  if (!s.active || request.session !== s.session) return { error: "Playback changed. Refresh and try again.", state: s };
  if (request.action === "preview") {
    if (!/^[a-f0-9]{32}$/.test(request.id)) throw Error("Invalid preview ID");
    const path = utils.resolvePath("@tmp/lanremote-preview-" + request.id + ".jpg");
    if (!path) throw Error("Preview path unavailable");
    mpv.command("screenshot-to-file", [path, "video"]);
    return { accepted: true };
  }
  const v = request.value;
  switch (request.action) {
    case "fullscreen":
      if (typeof v !== "boolean") throw Error("Invalid fullscreen state");
      if (s.fullscreen !== v) core.window.fullscreen = v;
      break;
    case "play": core.resume(); break;
    case "pause": core.pause(); break;
    case "seek":
      if (!s.seekable || !Number.isFinite(v) || v < 0 || v > s.duration) throw Error("Invalid seek position");
      core.seekTo(v); break;
    case "skip":
      if (!s.seekable || (v !== -10 && v !== 10)) throw Error("Invalid skip");
      core.seek(v, false); break;
    case "volume":
      if (!Number.isFinite(v) || v < 0 || v > s.maxVolume) throw Error("Invalid volume");
      core.audio.volume = v; break;
    case "mute": core.audio.muted = !s.muted; break;
    case "previous": if (s.previous) playlist.playPrevious(); break;
    case "next": if (s.next) playlist.playNext(); break;
    case "audio":
    case "subtitle": {
      const type = request.action === "audio" ? "audio" : "sub";
      if (!(type === "sub" && v === 0) && !s.tracks.some(t => t.type === type && t.id === v)) throw Error("Track is unavailable");
      if (type === "audio") core.audio.id = v; else core.subtitle.id = v;
      break;
    }
    default: throw Error("Unknown command");
  }
  // IINA/mpv may apply changes asynchronously; the next browser poll reads actual state.
  return { accepted: true };
}
function tick() {
  if (!registered) return;
  try {
    const now = Date.now();
    if (now - lastLease > 5000) register(false);
    else if (now - lastPlaybackCheck >= 1000) {
      lastPlaybackCheck = now;
      if (isPlaying() !== playing) register(false);
    }
    const requestPath = prefix + ".request.json";
    if (!file.exists(requestPath)) return;
    const request = JSON.parse(file.read(requestPath, {}));
    if (!request || !request.id || request.id === lastRequest) return;
    lastRequest = request.id;
    if (!Number.isFinite(request.deadline) || request.deadline < Date.now()) return;
    let result;
    try { result = execute(request); }
    catch (e) { result = { error: String(e.message || e) }; }
    file.write(prefix + ".reply.json", JSON.stringify({ id: request.id, result }));
  } catch (e) { console.log("[LAN Remote] Mailbox: " + String(e)); }
}
