const { core, mpv, playlist, event, global } = iina;
const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
let generation = 0;
let closing = false;
function report(preferred) {
  if (!closing) global.postMessage("remote.register", { preferred: !!preferred });
}
event.on("iina.window-main.changed", active => { if (active) report(true); });
event.on("iina.file-loaded", () => { closing = false; generation++; report(true); });
event.on("iina.window-will-close", () => {
  closing = true; global.postMessage("remote.unregister", {});
});
setTimeout(() => { if (core.window.loaded) report(false); }, 500);
const number = (name, fallback = 0) => {
  try { const n = mpv.getNumber(name); return Number.isFinite(n) ? n : fallback; }
  catch (_) { return fallback; }
};
function state() {
  if (closing || !core.window.loaded || mpv.getFlag("idle-active")) return { active: false };
  const title = mpv.getString("media-title");
  if (!title) return { active: false };
  const tracks = (mpv.getNative("track-list") || []).filter(t => t.type === "audio" || t.type === "sub")
    .map(t => ({ id: t.id, type: t.type, title: t.title || "", lang: t.lang || "", codec: t.codec || "", selected: !!t.selected }));
  const pos = number("playlist-pos", -1), count = number("playlist-count");
  return {
    active: true, session: id + ":" + generation, title: String(title),
    position: number("time-pos"), duration: number("duration"),
    seekable: mpv.getFlag("seekable"), paused: mpv.getFlag("pause"),
    volume: number("volume"), maxVolume: Math.max(100, number("volume-max", 100)),
    muted: mpv.getFlag("mute"), tracks: tracks,
    audio: Number(core.audio.id) || 0, subtitle: Number(core.subtitle.id) || 0,
    previous: pos > 0, next: pos >= 0 && pos + 1 < count
  };
}
function execute(request) {
  const s = state();
  if (request.action === "state") return { state: s };
  if (!s.active || request.session !== s.session) return { error: "Playback changed. Refresh and try again.", state: s };
  const v = request.value;
  switch (request.action) {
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
global.onMessage("remote.command", request => {
  let reply;
  try { reply = execute(request); }
  catch (e) { reply = { error: String(e.message || e) }; }
  global.postMessage("remote.reply", { id: request.id, result: reply });
});
