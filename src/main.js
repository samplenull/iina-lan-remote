const { core, mpv, playlist, event, file, console, utils } = iina;
const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
const prefix = "@tmp/lanremote-player-" + id;
let generation = 0, ready = false, registered = false, timer, focused = 0, lastLease = 0;
let mediaTitle = "", playing = false, lastPlaybackCheck = 0;
let trackCache=null, trackRead=0, detailCache=null, detailRead=0, detailDirtyUntil=0;
let lastCommand="", lastBackground="";
function invalidateDetails() { trackCache=null; detailCache=null; }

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
  if (!timer) timer = setInterval(tick, 100);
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
  invalidateDetails();
  ready = false;
  registered = true;
  mediaTitle = "";
  register(false);
  ensureTimer();
});
event.on("iina.file-loaded", () => {
  generation++;
  invalidateDetails();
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
function readTracks(force=false) {
  const now=Date.now();
  if (!force && trackCache && now-trackRead<10000) return trackCache;
  const tracks=[];
  // Use scalar properties rather than native mpv node objects.
  const trackCount = Math.min(256, Math.max(0, number("track-list/count")));
  for (let i = 0; i < trackCount; i++) {
    const prefix = "track-list/" + i + "/";
    const type = mpv.getString(prefix + "type");
    if (type !== "audio" && type !== "sub") continue;
    tracks.push({ id: number(prefix + "id"), type, title: mpv.getString(prefix + "title") || "",
      lang: mpv.getString(prefix + "lang") || "", codec: mpv.getString(prefix + "codec") || "" });
  }
  trackCache=tracks;trackRead=now;
  return tracks;
}
function readDetails() {
  const now=Date.now();
  if (detailCache && now>=detailDirtyUntil && now-detailRead<3000) return detailCache;
  const pos=number("playlist-pos",-1), count=number("playlist-count");
  detailCache={
    title:String(mpv.getString("media-title") || mediaTitle),
    duration:number("duration"), seekable:mpv.getFlag("seekable"),
    fullscreen:core.window.fullscreen === true,
    maxVolume:Math.max(100,number("volume-max",100)),
    audio:Number(mpv.getString("aid"))||0, subtitle:Number(mpv.getString("sid"))||0,
    previous:pos>0, next:pos>=0&&pos+1<count
  };
  detailRead=now;
  return detailCache;
}
function activeSession() {
  return ready && !mpv.getFlag("idle-active");
}
function state() {
  if (!activeSession()) return {active:false};
  const details=readDetails();
  if (!details.title) return {active:false};
  return {
    active:true, session:id+":"+generation, ...details,
    position:number("time-pos"), paused:mpv.getFlag("pause"),
    volume:number("volume"), muted:mpv.getFlag("mute"), tracks:readTracks()
  };
}
function execute(request) {
  if (request.action === "state") return {state:state()};
  if (!activeSession() || request.session !== id+":"+generation)
    return {error:"Playback changed. Refresh and try again."};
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
      core.window.fullscreen = v;
      detailCache=null;detailDirtyUntil=Date.now()+2500;
      break;
    case "play": core.resume(); break;
    case "pause": core.pause(); break;
    case "seek":
      if (!mpv.getFlag("seekable") || !Number.isFinite(v) || v < 0 || v > number("duration")) throw Error("Invalid seek position");
      core.seekTo(v); break;
    case "skip":
      if (!mpv.getFlag("seekable") || (v !== -10 && v !== 10)) throw Error("Invalid skip");
      core.seek(v, false); break;
    case "volume":
      if (!Number.isFinite(v) || v < 0 || v > Math.max(100,number("volume-max",100))) throw Error("Invalid volume");
      core.audio.volume = v; break;
    case "mute": core.audio.muted = !mpv.getFlag("mute"); break;
    case "previous": if(number("playlist-pos",-1)>0)playlist.playPrevious(); detailCache=null; break;
    case "next": {const pos=number("playlist-pos",-1);if(pos>=0&&pos+1<number("playlist-count"))playlist.playNext();detailCache=null;break;}
    case "audio":
    case "subtitle": {
      const type = request.action === "audio" ? "audio" : "sub";
      if (!(type === "sub" && v === 0) && !readTracks(true).some(t => t.type === type && t.id === v)) throw Error("Track is unavailable");
      if (type === "audio") core.audio.id = v; else core.subtitle.id = v;
      detailCache=null;detailDirtyUntil=Date.now()+1000;
      break;
    }
    default: throw Error("Unknown command");
  }
  // IINA/mpv may apply changes asynchronously; the next browser poll reads actual state.
  return { accepted: true };
}
function processMailbox(suffix, previous) {
  const requestPath=prefix+suffix+".request.json";
  if(!file.exists(requestPath))return null;
  const request=JSON.parse(file.read(requestPath,{}));
  if(!request||!request.id||request.id===previous)return null;
  if(!Number.isFinite(request.deadline)||request.deadline<Date.now())return request.id;
  let result;
  try{result=execute(request)}catch(e){result={error:String(e.message||e)}}
  file.write(prefix+suffix+".reply.json",JSON.stringify({id:request.id,result}));
  return request.id;
}
function tick() {
  if (!registered) return;
  try {
    const cmd=processMailbox(".command",lastCommand);
    if(cmd)lastCommand=cmd;
    const now = Date.now();
    if (now - lastLease > 5000) register(false);
    else if (now - lastPlaybackCheck >= 1000) {
      lastPlaybackCheck = now;
      if (isPlaying() !== playing) register(false);
    }
    if(cmd)return;
    const background=processMailbox("",lastBackground);
    if(background)lastBackground=background;
  } catch (e) { console.log("[LAN Remote] Mailbox: " + String(e)); }
}
