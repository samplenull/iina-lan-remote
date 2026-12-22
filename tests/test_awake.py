"""Verify the bounded power assertion and its HTTP triggers without macOS."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from urllib.request import Request, urlopen
from urllib.error import HTTPError

spec = importlib.util.spec_from_file_location("lanremote_server", Path(__file__).resolve().parents[1] / "src/server.py")
server = importlib.util.module_from_spec(spec)
with patch.object(sys, "argv", ["server.py", "8765", "test", "test-mac", "", ""]):
    spec.loader.exec_module(server)


class AwakeLeaseTest(unittest.TestCase):
    def test_renew_reuses_process_and_expiration_stops_it(self):
        lease = server.AwakeLease()
        with patch.object(server.sys, "platform", "darwin"), patch.object(server.time, "monotonic") as clock, patch.object(server.subprocess, "Popen") as popen:
            process = popen.return_value
            process.poll.return_value = None
            clock.return_value = 100
            lease.renew()
            popen.assert_called_once_with(
                ["/usr/bin/caffeinate", "-d", "-w", str(os.getpid())],
                stdin=server.subprocess.DEVNULL, stdout=server.subprocess.DEVNULL,
                stderr=server.subprocess.DEVNULL)
            self.assertEqual(lease.deadline, 1900)
            clock.return_value = 1000
            lease.renew()
            self.assertEqual(lease.deadline, 2800)
            popen.assert_called_once()
            clock.return_value = 1900
            lease.expire()
            process.terminate.assert_not_called()
            clock.return_value = 2800
            lease.expire()
            process.terminate.assert_called_once()
            process.wait.assert_called_once_with(timeout=1)
            self.assertIsNone(lease.process)
            lease.renew()
            self.assertEqual(popen.call_count, 2)
            lease.close()
            self.assertEqual(process.terminate.call_count, 2)
            lease.renew()
            self.assertEqual(popen.call_count, 2)

    def test_missing_caffeinate_does_not_break_playback(self):
        lease = server.AwakeLease()
        with patch.object(server.sys, "platform", "darwin"), patch.object(server.subprocess, "Popen", side_effect=FileNotFoundError):
            lease.renew()
            self.assertIsNone(lease.process)
            lease.close()


class ActivityHTTPTest(unittest.TestCase):
    def test_only_foreground_activity_and_targeted_commands_renew(self):
        awake = Mock()
        players = [{"id": "win-1", "playing": False, "title": "Video", "focused": 1, "loading": False}]
        with tempfile.TemporaryDirectory() as tmp, patch.object(server, "ROOT", Path(tmp)), patch.object(server, "AWAKE", awake), patch.object(server, "list_players", return_value=players), patch.object(server, "player_available", side_effect=lambda player: player=="win-1"), patch.object(server, "preview", return_value=(204, b"")):
            httpd = server.Server(("127.0.0.1", 0), server.Handler)
            original_port = server.PORT
            server.PORT = httpd.server_port
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            try:
                def post(data, path="/api"):
                    req = Request(f"http://127.0.0.1:{server.PORT}{path}",
                                  data=json.dumps(data).encode(), headers={"Content-Type":"application/json", "X-IINA-Remote":"1"})
                    with urlopen(req, timeout=5) as response:
                        return response.status

                def reply(path, req):
                    if req["action"] == "pause":
                        # The assertion must already be held before sending the pause.
                        self.assertEqual(awake.renew.call_count, 2)
                    if req["action"] == "state":
                        result = {"state": {"active": True, "session":"win-1:1"}}
                    else:
                        result = {"accepted": True}
                    dest = path.with_name(path.name.replace(".request.json", ".reply.json"))
                    dest.write_text(json.dumps({"id": req["id"], "result":result}))

                with patch.object(server, "atomic_json", side_effect=reply):
                    self.assertEqual(post({"action":"state", "activity": True}), 200)
                    self.assertEqual(awake.renew.call_count, 1)
                    for _ in range(3):
                        self.assertEqual(post({"action":"state", "activity":False}), 200)
                    self.assertEqual(post({"session":"win-1:1"}, "/preview"), 204)
                    self.assertEqual(awake.renew.call_count, 1)
                    self.assertEqual(post({"action":"pause", "session":"missing:1"}), 200)
                    self.assertEqual(awake.renew.call_count, 1)
                    with self.assertRaises(HTTPError) as invalid:
                        post({"action":"state", "activity":"yes"})
                    self.assertEqual(invalid.exception.code, 400)
                    self.assertEqual(awake.renew.call_count, 1)
                    self.assertEqual(post({"action":"pause", "session":"win-1:1"}), 200)
                    self.assertEqual(awake.renew.call_count, 2)
            finally:
                httpd.shutdown()
                httpd.server_close()
                thread.join(timeout=2)
                server.PORT = original_port


class PriorityTest(unittest.TestCase):
    def test_command_does_not_wait_for_background_request(self):
        players = [{"id":"win-1","playing":True,"title":"Video","focused":1,"loading":False}]
        started, release = threading.Event(), threading.Event()
        replies = {}
        with tempfile.TemporaryDirectory() as tmp, patch.object(server, "ROOT", Path(tmp)), patch.object(server, "list_players", return_value=players), patch.object(server, "player_available", side_effect=lambda player: player=="win-1"), patch.object(server, "AWAKE"):
            def publish(path, req):
                if req["action"]=="state":
                    started.set()
                    if not release.wait(3):
                        raise TimeoutError("background blocked command")
                dest=path.with_name(path.name.replace(".request.json", ".reply.json"))
                dest.write_text(json.dumps({"id":req["id"],"result":{"state":{"active":True}} if req["action"]=="state" else {"accepted":True}}))
            with patch.object(server, "atomic_json", side_effect=publish):
                background=threading.Thread(target=lambda:replies.update(state=server.exchange({"id":"state-id","action":"state"})))
                background.start()
                try:
                    self.assertTrue(started.wait(1))
                    status,result=server.exchange({"id":"command-id","action":"pause","session":"win-1:1"})
                    self.assertEqual(status,200)
                    self.assertTrue(result["accepted"])
                    self.assertTrue(background.is_alive())
                finally:
                    release.set()
                    background.join(3)
            self.assertEqual(replies["state"][0],200)


if __name__ == "__main__":
    unittest.main()
