const { global, utils, http, console, menu } = iina;
const assets = require("./assets.js");
const PORT = 8765;
const root = "http://127.0.0.1:" + PORT;
const players = [];
let active = null;
let pending = null;
let running = false;
let address = root;
let key = "";
let retryTimer;
const log = value => console.log("[LAN Remote] " + value);

global.onMessage("remote.register", (msg, label) => {
  if (typeof label !== "string" || !label) return;
  if (!players.includes(label)) players.push(label);
  if (!active || msg.preferred) active = label;
});
global.onMessage("remote.unregister", (_, label) => {
  const index = players.indexOf(label);
  if (index >= 0) players.splice(index, 1);
  if (active === label) active = players[players.length - 1] || null;
});
global.onMessage("remote.reply", (msg, label) => {
  if (pending && pending.id === msg.id && pending.label === label) pending.result = msg.result;
});
function send(request) {
  if (!active) return { state: { active: false }, error: request.action === "state" ? undefined : "No active player" };
  pending = { id: request.id, label: active, result: null };
  try {
    // The real native implementation does not broadcast to ordinary players when target is null.
    global.postMessage(active, "remote.command", request);
    return pending.result || { state: { active: false }, error: "Player unavailable" };
  } finally { pending = null; }
}
function schedule(delay) {
  if (running) retryTimer = setTimeout(poll, delay);
}
function poll() {
  if (!running) return;
  const headers = { "X-Bridge-Key": key };
  // Return to IINA's main timer queue before touching player APIs.
  http.get(root + "/bridge/poll", { headers }).then(
    response => setTimeout(() => {
      if (!running) return;
      let request;
      try { request = JSON.parse(response.text); }
      catch (_) { schedule(500); return; }
      if (!request || !request.id) { schedule(0); return; }
      let result;
      try { result = send(request); } catch (e) { result = { error: String(e) }; }
      http.post(root + "/bridge/reply", {
        headers, data: { payload: JSON.stringify({ id: request.id, result }) }
      }).then(() => setTimeout(() => schedule(0), 0), () => setTimeout(() => schedule(250), 0));
    }, 0),
    () => setTimeout(() => schedule(750), 0)
  );
}
async function start() {
  if (running) return;
  try {
    const hostname = await utils.exec("/usr/sbin/scutil", ["--get", "LocalHostName"]);
    const name = hostname.stdout.trim();
    if (hostname.status === 0 && /^[A-Za-z0-9-]+$/.test(name)) address = "http://" + name + ".local:" + PORT;
    const uuid = await utils.exec("/usr/bin/uuidgen", []);
    key = uuid.stdout.trim();
    if (uuid.status !== 0 || !key) throw Error("Cannot generate bridge key");
    const candidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"];
    const python = candidates.find(p => iina.file.exists(p));
    if (!python) throw Error("Python 3 not found. Install Python 3 (e.g. brew install python).");
    running = true;
    log("Starting " + address + " using " + python);
    utils.exec(python, ["-u", "-c", assets.server, String(PORT), key, name, assets.html, assets.icon]).then(result => {
      running = false;
      clearTimeout(retryTimer);
      log("Server stopped (" + result.status + "): " + result.stderr);
    }, error => {
      running = false;
      clearTimeout(retryTimer);
      log("Cannot start server: " + JSON.stringify(error));
    });
    schedule(750);
  } catch (e) { running = false; log("Startup failed: " + String(e)); }
}
menu.addItem(menu.item("Open LAN Remote", () => { utils.open(address); }));
menu.addItem(menu.item("Start LAN Remote", () => { start(); }));
start();
