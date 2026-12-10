# Keeps uploaded files on the service's volume. No dependencies and no
# Dockerfile: Meridian builds it with Railpack, which finds main.py. It has
# no domain: the api sends /uploads/* here over the private network.
import json
import os
import re
import signal
import socket
import threading
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "8080"))
DATA_DIR = Path(os.environ.get("DATA_DIR", "/data"))
MAX_BYTES = 10 * 1024 * 1024
# No leading dot, so a name never clashes with a file being written.
NAME = re.compile(r"^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$")
NODE = os.environ.get("MERIDIAN_NODE_NAME") or socket.gethostname()


def listing():
    files = [path for path in DATA_DIR.iterdir() if path.is_file() and NAME.match(path.name)]
    files.sort(key=lambda path: path.stat().st_mtime, reverse=True)
    return [
        {
            "name": path.name,
            "bytes": path.stat().st_size,
            "modified": datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat(),
        }
        for path in files
    ]


class Handler(BaseHTTPRequestHandler):
    def send_json(self, status, body):
        data = json.dumps(body, indent=2).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def file_name(self):
        if not self.path.startswith("/files/"):
            return None
        name = self.path.removeprefix("/files/")
        return name if NAME.match(name) else None

    def do_GET(self):
        if self.path == "/healthz":
            return self.send_json(200, {"ok": True, "node": NODE, "dir": str(DATA_DIR)})
        if self.path == "/files":
            return self.send_json(200, {"dir": str(DATA_DIR), "node": NODE, "files": listing()})
        name = self.file_name()
        if not name or not (DATA_DIR / name).is_file():
            return self.send_json(404, {"error": "not found"})
        data = (DATA_DIR / name).read_bytes()
        self.send_response(200)
        self.send_header("content-type", "application/octet-stream")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # PUT /files/<name> with the file as the body.
    def do_PUT(self):
        name = self.file_name()
        if not name:
            return self.send_json(400, {"error": "PUT /files/<name>, name of letters, digits, . _ -"})
        if self.headers.get("content-length") is None:
            return self.send_json(411, {"error": "send a content-length"})
        size = int(self.headers["content-length"])
        if size > MAX_BYTES:
            return self.send_json(413, {"error": f"at most {MAX_BYTES} bytes"})
        data = self.rfile.read(size)
        temp = DATA_DIR / f".{name}.part"
        temp.write_bytes(data)
        temp.replace(DATA_DIR / name)
        print(f"saved {name}, {len(data)} bytes", flush=True)
        self.send_json(201, {"name": name, "bytes": len(data), "node": NODE})

    def log_message(self, format, *args):
        print(f"{self.command} {self.path} {args[1] if len(args) > 1 else ''}", flush=True)


DATA_DIR.mkdir(parents=True, exist_ok=True)
server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
# shutdown() waits for serve_forever, so it runs off the signal handler.
signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=server.shutdown).start())
print(f"uploads listening on :{PORT} on {NODE}, files in {DATA_DIR}", flush=True)
server.serve_forever()
