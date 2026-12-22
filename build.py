"""Build the installable IINA package without third-party dependencies."""
from pathlib import Path
from base64 import b64encode
import json
import zipfile
import sys

root = Path(__file__).resolve().parent
src = root / "src"
assets = {
    "server": (src / "server.py").read_text(),
    "html": (src / "index.html").read_text(),
    "icon": b64encode((src / "icon.png").read_bytes()).decode(),
}
(src / "assets.js").write_text("module.exports = " + json.dumps(assets, ensure_ascii=True) + ";\n")
out = Path(sys.argv[1]) if len(sys.argv)>1 else root / "IINA-LAN-Remote-0.1.0.iinaplgz"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    for name in ["Info.json", "main.js", "global.js", "assets.js", "server.py", "index.html", "icon.png"]:
        archive.write(src / name, arcname=name)
print(out)
