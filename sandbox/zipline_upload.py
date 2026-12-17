"""Read one sandbox artifact and upload it to the operator's fixed Zipline endpoint."""
import http.client
import json
import mimetypes
import os
import re
import secrets
import subprocess
from urllib.parse import urlsplit


# Run inside the work container. Pin every parent with openat, never follow links.
READER = """
import os, stat, sys
parts = sys.argv[1].split('/')
limit = int(sys.argv[2])
flags = os.O_RDONLY | os.O_NOFOLLOW
fd = os.open('/work', flags | os.O_DIRECTORY)
for part in parts[:-1]:
    child = os.open(part, flags | os.O_DIRECTORY, dir_fd=fd)
    os.close(fd)
    fd = child
file = os.open(parts[-1], flags | os.O_NONBLOCK, dir_fd=fd)
info = os.fstat(file)
if not stat.S_ISREG(info.st_mode):
    sys.exit(1)
if info.st_size > limit:
    sys.exit(2)
with os.fdopen(file, 'rb') as source:
    remaining = info.st_size
    while remaining:
        data = source.read(min(65536, remaining))
        if not data:
            sys.exit(1)
        sys.stdout.buffer.write(data)
        remaining -= len(data)
    if source.read(1):
        sys.exit(1)
"""


def relative_path(value):
    if not isinstance(value, str) or len(value) > 1024:
        return None
    path = value.removeprefix("/work/")
    if re.search(r'[\x00-\x1f\x7f"\\]', path) or any(
            not part or part.startswith(".") for part in path.split("/")):
        return None
    try:
        if len(path.split("/")[-1].encode()) > 255:
            return None
    except UnicodeError:
        return None
    return path


def https_url(value):
    if not isinstance(value, str) or len(value) > 2048 or re.search(r'[\s\\\x00-\x1f\x7f]', value):
        return None
    url = urlsplit(value)
    if url.scheme == "https" and url.hostname and url.username is None and url.port != 0:
        return url
    return None


class Zipline:
    def __init__(self):
        self.token = os.environ.pop("ZIPLINE_TOKEN", "")
        base = os.environ.get("ZIPLINE_URL", "").rstrip("/")
        self.enabled = bool(base or self.token)
        if not self.enabled:
            return
        try:
            self.url = https_url(base)
        except ValueError:
            raise SystemExit("Invalid ZIPLINE_URL") from None
        if (not self.url or self.url.path or self.url.query or self.url.fragment or
                not re.fullmatch(r"[!-~]+", self.token)):
            raise SystemExit("Set ZIPLINE_URL to an HTTPS origin and ZIPLINE_TOKEN to a token")
        self.mb = int(os.environ.get("ZIPLINE_MAX_MB", "16"))
        if not 1 <= self.mb <= 64:
            raise SystemExit("ZIPLINE_MAX_MB must be 1..64")

    def upload(self, cid, path):
        limit = self.mb * 1024 * 1024
        try:
            proc = subprocess.run(
                ["docker", "exec", cid, "python3", "-I", "-S", "-c", READER, path, str(limit)],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
        except (OSError, subprocess.TimeoutExpired):
            return "file_error"
        if proc.returncode == 2 or len(proc.stdout) > limit:
            return "too_large"
        if proc.returncode or not proc.stdout:
            return "file_error"
        return self.send(path.split("/")[-1], proc.stdout)

    def send(self, filename, data):
        boundary = secrets.token_hex(24)
        mime = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        start = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                 f'filename="{filename}"\r\nContent-Type: {mime}\r\n\r\n').encode()
        end = f"\r\n--{boundary}--\r\n".encode()
        # Never follow redirects, retry a POST, or forward raw response bodies.
        conn = http.client.HTTPSConnection(self.url.hostname, self.url.port, timeout=60)
        try:
            conn.request("POST", "/api/upload", body=(start, data, end), headers={
                "Authorization": self.token,
                "Content-Type": "multipart/form-data; boundary=" + boundary,
                "Content-Length": str(len(start) + len(data) + len(end)),
            })
            response = conn.getresponse()
            if response.status in (401, 403, 429):
                return "upload_denied"
            if response.status == 413:
                return "too_large"
            if not 200 <= response.status < 300:
                return "upload_unknown" if response.status >= 500 else "upload_failed"
            result = json.loads(response.read(65536))
            item = result.get("files", [result])[0]
            link = item.get("url") if isinstance(item, dict) else item
            if not https_url(link) or self.token in link:
                return "upload_unknown"
            return {"url": link, "bytes": len(data)}
        except (OSError, http.client.HTTPException, ValueError, TypeError, AttributeError,
                IndexError, KeyError, RecursionError):
            return "upload_unknown"
        finally:
            conn.close()
