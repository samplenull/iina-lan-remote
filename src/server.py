"""Tiny local HTTP <-> IINA bridge. Only Python standard library."""
import ipaddress
import json
import os
import re
from pathlib import Path
import sys
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1])
RUN = sys.argv[2]
HOSTNAME = sys.argv[3].lower()
HTML = sys.argv[4].encode()
ICON = sys.argv[5].encode()  # Base64-encoded PNG, decoded on request.
PARENT = os.getppid()
ROOT = Path.cwd()
COMMAND_LOCK = threading.Lock()
BACKGROUND_LOCK = threading.Lock()
LAST_COMMAND = 0
LEASE_TTL = 15
PLAYER_NAME = re.compile(r"lanremote-player-[a-z0-9-]+\.lease\.json$")

def read_json(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None

def fresh(path):
    try:
        return time.time() - path.stat().st_mtime < LEASE_TTL
    except OSError:
        return False

def server_alive():
    lease = ROOT / "lanremote-server.json"
    data = read_json(lease)
    return fresh(lease) and isinstance(data, dict) and data.get("run") == RUN

# A single temporary display-power assertion, shared across all remote clients.
# -w ties the assertion to this helper if it exits unexpectedly.
class AwakeLease:
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.deadline = 0
        self.closed = False

    def renew(self):
        if sys.platform != "darwin":
            return
        with self.lock:
            if self.closed:
                return
            self.deadline = time.monotonic() + 1800
            if self.process is not None and self.process.poll() is None:
                return
            try:
                self.process = subprocess.Popen(
                    ["/usr/bin/caffeinate", "-d", "-w", str(os.getpid())],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL)
            except OSError:
                self.process = None

    def _stop(self):
        process, self.process = self.process, None
        self.deadline = 0
        if process is not None and process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            except ProcessLookupError:
                pass

    def expire(self):
        with self.lock:
            if self.process is not None and time.monotonic() >= self.deadline:
                self._stop()

    def close(self):
        with self.lock:
            self.closed = True
            self._stop()

AWAKE = AwakeLease()

def list_players():
    players = []
    for path in ROOT.glob("lanremote-player-*.lease.json"):
        if not PLAYER_NAME.fullmatch(path.name) or not fresh(path):
            continue
        lease = read_json(path)
        if isinstance(lease, dict) and type(lease.get("focused")) in (int, float):
            player = path.name.removeprefix("lanremote-player-").removesuffix(".lease.json")
            title = lease.get("title")
            players.append({"id": player, "title": title if isinstance(title, str) else "",
                            "loading": bool(lease.get("loading")), "playing": lease.get("playing") is True, "focused": lease["focused"]})
    return sorted(players, key=lambda p: (p["focused"], p["id"]), reverse=True)

def player_available(player):
    return bool(re.fullmatch(r"[a-z0-9-]{1,80}", player)) and fresh(ROOT / ("lanremote-player-" + player + ".lease.json"))

def choose_player(players, current, manual):
    known = {p["id"] for p in players}
    if manual and current in known:
        return current
    playing = [p["id"] for p in players if p["playing"]]
    if playing:
        return current if current in playing else playing[0]
    if current in known:
        return current
    return players[0]["id"] if players else None

def atomic_json(path, data):
    temp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False))
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)

def exchange(req):
    # Separate mailboxes let a command overtake pending state or preview work.
    global LAST_COMMAND
    action=req["action"]
    is_command=action not in ("state","preview")
    lock=COMMAND_LOCK if is_command else BACKGROUND_LOCK
    if action=="preview" and (COMMAND_LOCK.locked() or time.monotonic()-LAST_COMMAND<0.5):
        return 204, {}
    acquired=lock.acquire(blocking=False) if action=="preview" else lock.acquire(timeout=2)
    if not acquired:
        return (204,{}) if action=="preview" else (503,{"error":"Busy"})
    try:
        is_state = action == "state"
        if is_state:
            players = list_players()
            # Only discovery may select a fallback; playback commands never do.
            selected = choose_player(players, req.get("player"), req.get("manual", False))
        else:
            session = req.get("session") or ""
            selected = session.partition(":")[0]
            if not player_available(selected) or (req.get("player") is not None and req["player"] != selected):
                return 200, {"error": "Selected player is no longer available"}
        if not selected:
            return 200, {"state": {"active": False}, "players": players, "player": None}
        if is_command:
            LAST_COMMAND=time.monotonic()
            AWAKE.renew()
        prefix = "lanremote-player-" + selected + (".command" if is_command else "")
        request_path = ROOT / (prefix + ".request.json")
        reply_path = ROOT / (prefix + ".reply.json")
        deadline = time.monotonic() + 2.5
        req["deadline"] = int((time.time() + 2.5) * 1000)
        atomic_json(request_path, req)
        try:
            while time.monotonic() < deadline:
                reply = read_json(reply_path)
                if isinstance(reply, dict) and reply.get("id") == req["id"]:
                    result = reply["result"]
                    if is_state:
                        result.update({"players": players, "player": selected})
                    return 200, result
                time.sleep(0.015 if is_command else 0.04)
            if is_state:
                return 200, {"state": {"active": False}, "players": list_players(), "player": selected}
            return 503, {"error": "IINA not responding"}
        finally:
            request_path.unlink(missing_ok=True)
            reply_path.unlink(missing_ok=True)
    finally:
        if is_command: LAST_COMMAND=time.monotonic()
        lock.release()
PREVIEW_LOCK = threading.Lock()
PREVIEW_INTERVAL = 3
PREVIEW_LAST = 0
PREVIEW_SESSION = None
PREVIEW_BYTES = None

def jpeg_dimensions(data):
    # Read JPEG SOF dimensions without decoding, to avoid upscaling small frames.
    if len(data) < 4 or data[:2] != b"\xff\xd8" or data[-2:] != b"\xff\xd9":
        return None
    i = 2
    while i + 4 <= len(data):
        if data[i] != 255:
            return None
        while i < len(data) and data[i] == 255:
            i += 1
        if i >= len(data):
            return None
        marker = data[i]
        i += 1
        if marker in (0xD8, 0xD9, 0xDA):
            return None
        n = int.from_bytes(data[i:i+2], "big")
        if n < 2 or i+n > len(data):
            return None
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF) and n >= 8:
            return int.from_bytes(data[i+5:i+7], "big"), int.from_bytes(data[i+3:i+5], "big")
        i += n
    return None

def preview(session):
    global PREVIEW_LAST, PREVIEW_SESSION, PREVIEW_BYTES
    if not PREVIEW_LOCK.acquire(blocking=False):
        return 204, b""
    try:
        if time.monotonic() - PREVIEW_LAST < PREVIEW_INTERVAL:
            return (200, PREVIEW_BYTES) if PREVIEW_SESSION == session and PREVIEW_BYTES else (204, b"")
        PREVIEW_LAST = time.monotonic()
        PREVIEW_SESSION = session
        PREVIEW_BYTES = None
        rid = uuid.uuid4().hex
        original = ROOT / ("lanremote-preview-" + rid + ".jpg")
        resized = ROOT / ("lanremote-preview-" + rid + "-small.jpg")
        try:
            status, result = exchange({"id":rid, "action":"preview", "session":session})
            if status != 200 or not result.get("accepted"):
                if status==204: PREVIEW_LAST=0
                return 204, b""
            until = time.monotonic() + 1.5
            while time.monotonic() < until:
                try:
                    raw = original.read_bytes() if original.stat().st_size <= 20_000_000 else b""
                    dimensions = jpeg_dimensions(raw)
                    if dimensions:
                        break
                except OSError:
                    pass
                time.sleep(0.05)
            else:
                return 204, b""
            if max(dimensions) > 640 or len(raw) > 180_000:
                subprocess.run(["/usr/bin/sips", "-Z", "640", "-s", "format", "jpeg",
                                "-s", "formatOptions", "60", str(original), "--out", str(resized)],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=2)
                raw = resized.read_bytes()
            dimensions = jpeg_dimensions(raw)
            if not dimensions or max(dimensions) > 640 or len(raw) > 250_000:
                return 204, b""
            PREVIEW_BYTES = raw
            return 200, raw
        except (OSError, subprocess.SubprocessError):
            return 204, b""
        finally:
            original.unlink(missing_ok=True)
            resized.unlink(missing_ok=True)
    finally:
        PREVIEW_LOCK.release()

ACTIONS = {"state", "play", "pause", "fullscreen", "seek", "skip", "volume", "mute", "next", "previous", "audio", "subtitle"}
LOCAL_NETS = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8","172.16.0.0/12","192.168.0.0/16","127.0.0.0/8","169.254.0.0/16"))

def local_ip(value):
    try:
        address = ipaddress.ip_address(value)
        return any(address in network for network in LOCAL_NETS)
    except ValueError:
        return False

class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def log_message(self, *args):
        pass

    def send(self, status, body=b"", kind="application/json; charset=utf-8"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def public(self):
        host = self.headers.get("Host", "").lower()
        if not host.endswith(":" + str(PORT)):
            return False
        host = host.rsplit(":", 1)[0]
        if not (local_ip(host) or host == "localhost" or (HOSTNAME and host == HOSTNAME + ".local")):
            return False
        if not local_ip(self.client_address[0]):
            return False
        origin = self.headers.get("Origin")
        return not origin or origin.lower() == "http://" + self.headers.get("Host", "").lower()

    def read_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 65536:
            raise ValueError("Invalid length")
        body = self.rfile.read(length)
        return json.loads(body)

    def do_GET(self):
        if not self.public():
            return self.send(403, {"error":"Local network only"})
        if self.path in ("/", "/index.html"):
            return self.send(200, HTML, "text/html; charset=utf-8")
        if self.path in ("/icon.png", "/apple-touch-icon.png", "/favicon.ico"):
            from base64 import b64decode
            return self.send(200, b64decode(ICON), "image/png")
        return self.send(404, {"error":"Not found"})

    def do_POST(self):
        if self.path not in ("/api", "/preview") or not self.public() or self.headers.get("X-IINA-Remote") != "1":
            return self.send(403, {"error":"Forbidden"})
        if self.path == "/preview":
            try:
                session = self.read_body()["session"]
                if not isinstance(session, str) or len(session) > 128:
                    raise ValueError()
            except (ValueError, TypeError, KeyError):
                return self.send(400, {"error":"Invalid session"})
            status, data = preview(session)
            return self.send(status, data, "image/jpeg")
        try:
            req = self.read_body()
            if not isinstance(req, dict) or req.get("action") not in ACTIONS:
                raise ValueError()
            action = req["action"]
            if action != "state" and not isinstance(req.get("session"), str):
                raise ValueError()
            player = req.get("player")
            if player is not None and (not isinstance(player, str) or not re.fullmatch(r"[a-z0-9-]{1,80}", player)):
                raise ValueError()
            manual = req.get("manual", player is not None)
            if type(manual) is not bool:
                raise ValueError()
            activity = req.get("activity", False)
            if type(activity) is not bool:
                raise ValueError()
            value = req.get("value")
            if action == "fullscreen" and type(value) is not bool:
                raise ValueError()
            if action in ("seek", "skip", "volume", "audio", "subtitle") and (type(value) not in (int, float) or not -1e9 < value < 1e9):
                raise ValueError()
        except (ValueError, TypeError, KeyError):
            return self.send(400, {"error":"Invalid command"})
        if action == "state" and activity:
            AWAKE.renew()
        rid = uuid.uuid4().hex
        req = {"id":rid,"action":action,"value":value,"session":req.get("session"),"player":player,"manual":manual}
        status, result = exchange(req)
        return self.send(status, result)

class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

if __name__ == "__main__":
    server = Server(("0.0.0.0", PORT), Handler)
    server.timeout = 1
    print("HTTP ready on port", PORT, flush=True)
    try:
        last_cleanup = 0
        while os.getppid() == PARENT and server_alive():
            server.handle_request()
            AWAKE.expire()
            if time.monotonic() - last_cleanup > 60:
                last_cleanup = time.monotonic()
                for path in ROOT.glob("lanremote-preview-*.jpg"):
                    try:
                        if time.time() - path.stat().st_mtime > 60:
                            path.unlink(missing_ok=True)
                    except OSError:
                        pass
    finally:
        AWAKE.close()
        server.server_close()
