"""Build the installable IINA package without third-party dependencies."""
from pathlib import Path
from base64 import b64encode
import json
import re
import zipfile
import sys

root = Path(__file__).resolve().parent
src = root / "src"
manifest = json.loads((root / "Info.json").read_text())
version = manifest["version"]
if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
    raise ValueError("Expected a numeric major.minor.patch version")
if type(manifest.get("ghVersion")) is not int or manifest["ghVersion"] < 1:
    raise ValueError("Expected a positive integer ghVersion")
assets = {
    "server": (src / "server.py").read_text(),
    "html": (src / "index.html").read_text(),
    "icon": b64encode((src / "icon.png").read_bytes()).decode(),
}
(src / "assets.js").write_text("module.exports = " + json.dumps(assets, ensure_ascii=True) + ";\n")
out = Path(sys.argv[1]) if len(sys.argv) > 1 else root / f"IINA-LAN-Remote-{version}.iinaplgz"
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
    archive.write(root / "Info.json", arcname="Info.json")
    for name in ["main.js", "global.js", "assets.js", "server.py", "index.html", "icon.png"]:
        archive.write(src / name, arcname=f"src/{name}")
with zipfile.ZipFile(out) as archive:
    assert archive.testzip() is None
    for key in ("entry", "globalEntry"):
        assert manifest[key] in archive.namelist()
print(out)
