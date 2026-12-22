"""Tiny local HTTP <-> IINA bridge. Only Python standard library."""
import ipaddress
import json
import os
import re
from pathlib import Path
import sys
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
LOCK = threading.Lock()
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

def select_player():
    players = []
    for path in ROOT.glob("lanremote-player-*.lease.json"):
        if not PLAYER_NAME.fullmatch(path.name) or not fresh(path):
            continue
        lease = read_json(path)
        if isinstance(lease, dict) and type(lease.get("focused")) in (int, float):
            players.append((lease["focused"], path.name.removesuffix(".lease.json")))
    return max(players)[1] if players else None

def atomic_json(path, data):
    temp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    try:
        temp.write_text(json.dumps(data, ensure_ascii=False))
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)

def exchange(req):
    # Only one outstanding request; player timers and HTTP handlers never
    # execute arbitrary paths supplied by a client.
    if not LOCK.acquire(timeout=2):
        return 503, {"error": "Busy"}
    try:
        player = select_player()
        if not player:
            return 200, {"state": {"active": False}} if req["action"] == "state" else {"error": "No active player"}
        request_path = ROOT / (player + ".request.json")
        reply_path = ROOT / (player + ".reply.json")
        deadline = time.monotonic() + 2.5
        req["deadline"] = int((time.time() + 2.5) * 1000)
        atomic_json(request_path, req)
        try:
            while time.monotonic() < deadline:
                reply = read_json(reply_path)
                if isinstance(reply, dict) and reply.get("id") == req["id"]:
                    return 200, reply["result"]
                time.sleep(0.04)
            return 503, {"error": "IINA not responding"}
        finally:
            request_path.unlink(missing_ok=True)
            reply_path.unlink(missing_ok=True)
    finally:
        LOCK.release()
ACTIONS = {"state", "play", "pause", "seek", "skip", "volume", "mute", "next", "previous", "audio", "subtitle"}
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
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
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
        if self.path != "/api" or not self.public() or self.headers.get("X-IINA-Remote") != "1":
            return self.send(403, {"error":"Forbidden"})
        try:
            req = self.read_body()
            if not isinstance(req, dict) or req.get("action") not in ACTIONS:
                raise ValueError()
            action = req["action"]
            if action != "state" and not isinstance(req.get("session"), str):
                raise ValueError()
            value = req.get("value")
            if action in ("seek", "skip", "volume", "audio", "subtitle") and (type(value) not in (int, float) or not -1e9 < value < 1e9):
                raise ValueError()
        except (ValueError, TypeError, KeyError):
            return self.send(400, {"error":"Invalid command"})
        rid = uuid.uuid4().hex
        req = {"id":rid,"action":action,"value":value,"session":req.get("session")}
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
        while os.getppid() == PARENT and server_alive():
            server.handle_request()
    finally:
        server.server_close()
