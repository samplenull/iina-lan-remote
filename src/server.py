"""Tiny local HTTP <-> IINA bridge. Only Python standard library."""
import hmac
import ipaddress
import json
import os
import queue
import re
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

PORT = int(sys.argv[1])
KEY = sys.argv[2]
HOSTNAME = sys.argv[3].lower()
HTML = sys.argv[4].encode()
ICON = sys.argv[5].encode()  # Base64-encoded PNG, decoded on request.
PARENT = os.getppid()
LAST_POLL = time.monotonic()
JOBS = queue.Queue(maxsize=16)
PENDING = {}
LOCK = threading.Lock()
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

    def internal(self):
        return self.client_address[0] == "127.0.0.1" and hmac.compare_digest(self.headers.get("X-Bridge-Key", ""), KEY)

    def read_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 65536:
            raise ValueError("Invalid length")
        body = self.rfile.read(length)
        if "application/x-www-form-urlencoded" in self.headers.get("Content-Type", ""):
            return {k: v[0] for k, v in parse_qs(body.decode()).items()}
        return json.loads(body)

    def do_GET(self):
        global LAST_POLL
        if self.path == "/bridge/poll":
            if not self.internal():
                return self.send(403, {"error":"Forbidden"})
            LAST_POLL = time.monotonic()
            until = time.monotonic() + 5
            while time.monotonic() < until:
                try:
                    job = JOBS.get(timeout=max(0.01, until-time.monotonic()))
                except queue.Empty:
                    break
                if job["deadline"] > time.monotonic():
                    return self.send(200, job["request"])
            return self.send(200, None)
        if not self.public():
            return self.send(403, {"error":"Local network only"})
        if self.path in ("/", "/index.html"):
            return self.send(200, HTML, "text/html; charset=utf-8")
        if self.path in ("/icon.png", "/apple-touch-icon.png", "/favicon.ico"):
            from base64 import b64decode
            return self.send(200, b64decode(ICON), "image/png")
        return self.send(404, {"error":"Not found"})

    def do_POST(self):
        if self.path == "/bridge/reply":
            if not self.internal():
                return self.send(403, {"error":"Forbidden"})
            try:
                reply = json.loads(self.read_body()["payload"])
                with LOCK:
                    slot = PENDING.get(reply["id"])
                    if slot:
                        slot["reply"] = reply["result"]
                        slot["event"].set()
                return self.send(200, {"ok":True})
            except (ValueError, KeyError, TypeError):
                return self.send(400, {"error":"Invalid bridge reply"})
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
        slot = {"event":threading.Event(),"reply":None}
        with LOCK:
            if len(PENDING) >= 16:
                return self.send(503, {"error":"Busy"})
            PENDING[rid] = slot
        try:
            JOBS.put_nowait({"request": req, "deadline":time.monotonic()+3})
            if not slot["event"].wait(3):
                return self.send(503, {"error":"IINA not responding"})
            return self.send(200, slot["reply"])
        except queue.Full:
            return self.send(503, {"error":"Busy"})
        finally:
            with LOCK:
                PENDING.pop(rid, None)

class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

if __name__ == "__main__":
    server = Server(("0.0.0.0", PORT), Handler)
    server.timeout = 1
    print("HTTP ready on port", PORT, flush=True)
    try:
        while os.getppid() == PARENT and time.monotonic() - LAST_POLL < 30:
            server.handle_request()
    finally:
        server.server_close()
