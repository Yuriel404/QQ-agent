"""Run from repo root with python -B test/zipline.py (local Docker, no external upload)."""
import sys
import os
import json
import secrets
import subprocess
from pathlib import Path
from unittest.mock import patch
from email.parser import BytesParser
from email.policy import default

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "sandbox"))
secret = secrets.token_hex(24)
os.environ.update(ZIPLINE_URL="https://files.example.org", ZIPLINE_TOKEN=secret, ZIPLINE_MAX_MB="1")
import server

pool = server.Workspaces()
key = secrets.token_hex(32)
other = secrets.token_hex(32)
link = "https://files.example.org/u/test.zip"


def share(path, chat=key):
    return pool.call(chat, "zipline_upload", {"path": path})


try:
    with patch("zipline_upload.http.client.HTTPSConnection") as client:
        response = client.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = json.dumps({"files": [{"url": link}]}).encode()
        result = pool.call(key, "exec", {"script": r"""
set -e
test -z "$ZIPLINE_TOKEN"
mkdir out
printf '\000\001\377' > 'out/结果 1.zip'
ln -s /etc/passwd link
ln -s out alias
mkfifo pipe
truncate -s 2M big
"""})
        assert result["exitCode"] == 0, result
        for path in ["../a", "/etc/passwd", "/work/../a", ".env", "link", "alias/结果 1.zip", "pipe", "out", "missing"]:
            assert share(path) == "file_error", path
        assert share("big") == "too_large"
        assert share("out/结果 1.zip", other) == "file_error"
        assert pool.call(key, "zipline_upload", {"path": "link", "url": link}) == "invalid"
        client.assert_not_called()
        assert share("/work/out/结果 1.zip") == {"url": link, "bytes": 3}
        client.assert_called_once_with("files.example.org", None, timeout=60)
        request = client.return_value.request
        assert request.call_args.args == ("POST", "/api/upload")
        headers = request.call_args.kwargs["headers"]
        assert headers["Authorization"] == secret
        body = b"".join(request.call_args.kwargs["body"])
        assert len(body) == int(headers["Content-Length"])
        msg = BytesParser(policy=default).parsebytes(
            ("Content-Type: " + headers["Content-Type"] + "\r\n\r\n").encode() + body)
        part, = msg.iter_parts()
        assert part.get_filename() == "结果 1.zip"
        assert part.get_payload(decode=True) == bytes([0, 1, 255])
        for status, expected in [(302, "upload_failed"), (401, "upload_denied"), (413, "too_large"), (500, "upload_unknown")]:
            response.status = status
            assert share("out/结果 1.zip") == expected
        response.status = 200
        response.read.return_value = b'{"url":"javascript:bad"}'
        assert share("out/结果 1.zip") == "upload_unknown"
        assert request.call_count == 6
        print("Zipline Docker checks passed")
finally:
    pool.prune(all_items=True)
    for item in (key, other):
        volume = "qq-sandbox-" + server.hashlib.sha256(item.encode()).hexdigest()
        subprocess.run(["docker", "volume", "rm", volume], check=False)
