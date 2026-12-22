const { utils, file, console, menu } = iina;
const assets = require("./assets.js");
const PORT = 8765;
const root = "http://127.0.0.1:" + PORT;
let running = false;
let starting = false;
let address = root;
let heartbeat;
const lease = "@tmp/lanremote-server.json";
const log = value => console.log("[LAN Remote] " + value);

async function start() {
  if (starting || running) return;
  starting = true;
  try {
    const hostname = await utils.exec("/usr/sbin/scutil", ["--get", "LocalHostName"]);
    const name = hostname.status === 0 ? hostname.stdout.trim() : "";
    if (/^[A-Za-z0-9-]+$/.test(name)) address = "http://" + name + ".local:" + PORT;
    const candidates = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"];
    const python = candidates.find(p => file.exists(p));
    if (!python) throw Error("Python 3 not found. Install Python 3 (e.g. brew install python).");
    const run = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
    function renew() { file.write(lease, JSON.stringify({ run })); }
    renew();
    heartbeat = setInterval(renew, 5000);
    running = true;
    log("Starting " + address + " using " + python);
    // The helper and player scripts communicate only through files in the shared
    // plugin temp directory, not iina.http or cross-context global messages.
    utils.exec(python, ["-u", "-c", assets.server, String(PORT), run, name, assets.html, assets.icon], "@tmp/").then(result => {
      running = false;
      clearInterval(heartbeat);
      log("Server stopped (" + result.status + "): " + result.stderr);
    }, error => {
      running = false;
      clearInterval(heartbeat);
      log("Cannot start server: " + JSON.stringify(error));
    });
  } catch (e) {
    running = false;
    if (heartbeat) clearInterval(heartbeat);
    log("Startup failed: " + String(e));
  } finally {
    starting = false;
  }
}
menu.addItem(menu.item("Open LAN Remote", () => { utils.open(address); }));
menu.addItem(menu.item("Start LAN Remote", () => { start(); }));
start();
