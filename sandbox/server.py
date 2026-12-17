"""TLS or loopback MCP endpoint. Run under a dedicated Linux user with rootless Docker."""
import hmac
import json
import os
import re
import secrets
import ssl
import ipaddress
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

IMAGE = os.environ.get("SANDBOX_IMAGE", "python:3.13-slim-bookworm")
LIMIT = 4
IDLE = 1800
OUTPUT = 12000
COMMAND = 32768
SESSION = secrets.token_hex(8)
TOOLS = [
    {"name": "exec", "description": "在当前聊天专用的离线 Linux 沙盒执行 Bash，可用 python3。每次从 /work 启动，临时文件跨调用保留，环境变量不保留。超时或输出超限会销毁工作区。返回退出码和合并输出。",
     "inputSchema": {"type": "object", "additionalProperties": False, "required": ["script"],
                     "properties": {"script": {"type": "string", "minLength": 1, "maxLength": COMMAND},
                                    "seconds": {"type": "integer", "minimum": 1, "maximum": 15, "default": 10}}}},
    {"name": "reset", "description": "清空当前聊天的沙盒，永久删除该工作区内的临时文件并停止进程。下次执行时创建新容器。",
     "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}}},
]


def docker(*args):
    result = subprocess.run(["docker", *args], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6)
    if result.returncode:
        raise RuntimeError("Docker operation failed: " + args[0])
    return result.stdout.decode().strip()


def run_script(cid, script, seconds):
    # No interpolation into a host shell. Send the script through stdin, never as Docker options.
    proc = subprocess.Popen(["docker", "exec", "-i", "-w", "/work", cid, "/bin/bash", "-s"],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = bytearray()
    overflow = threading.Event()

    def capture():
        while chunk := proc.stdout.read1(4096):
            if len(output) + len(chunk) > OUTPUT:
                output.extend(chunk[:OUTPUT - len(output)])
                overflow.set()
                return
            output.extend(chunk)

    def feed():
        try:
            with proc.stdin:
                proc.stdin.write(script.encode() + b"\n")
        except (BrokenPipeError, OSError):
            pass

    reader = threading.Thread(target=capture, daemon=True)
    writer = threading.Thread(target=feed, daemon=True)
    reader.start()
    writer.start()
    deadline = time.monotonic() + seconds
    reason = None
    try:
        while proc.poll() is None:
            if overflow.wait(0.04) or time.monotonic() >= deadline:
                reason = "output_limit" if overflow.is_set() else "timeout"
                break
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=2)
        writer.join(1)
        reader.join(1)
        proc.stdout.close()
    if overflow.is_set():
        reason = "output_limit"
    if reason:
        return {"error": reason, "workspaceReset": True}
    return {"exitCode": proc.returncode, "output": output.decode("utf-8", "replace")}


class Workspaces:
    def __init__(self):
        self.items = {}
        self.busy = set()
        self.lock = threading.Lock()

    def drop(self, key):
        if key in self.items:
            cid, _ = self.items[key]
            try:
                docker("rm", "-f", cid)
            except (RuntimeError, subprocess.TimeoutExpired):
                # Auto-remove may have already destroyed it. Keep tracking on daemon failure.
                if docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid):
                    raise
            with self.lock:
                del self.items[key]

    def prune(self, all_items=False):
        with self.lock:
            keys = list(self.items)
        for key in keys:
            with self.lock:
                if key in self.busy or key not in self.items:
                    continue
                if not all_items and time.monotonic() - self.items[key][1] <= IDLE:
                    continue
                self.busy.add(key)
            try:
                self.drop(key)
            finally:
                with self.lock:
                    self.busy.remove(key)

    def create(self, key):
        cid = docker("run", "-d", "--rm", "--pull=never", "--init",
                     "--label", "qq-agent.sandbox=" + SESSION, "--network=none",
                     "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                     "--user=65534:65534", "--pids-limit=64", "--cpus=0.5",
                     "--memory=256m", "--memory-swap=256m", "--ulimit", "nofile=256:256",
                     "--log-driver=none", "--shm-size=8m", "--env", "HOME=/work",
                     "--tmpfs", "/work:rw,nosuid,nodev,size=64m,uid=65534,gid=65534,mode=0700",
                     "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m,mode=1777",
                     "--workdir=/work", "--entrypoint=/bin/sleep", IMAGE, "14400")
        if not re.fullmatch("[a-f0-9]{64}", cid):
            raise RuntimeError("Unexpected Docker ID")
        with self.lock:
            self.items[key] = (cid, time.monotonic())
        return cid

    def call(self, key, name, args):
        if not isinstance(args, dict) or name not in ("exec", "reset"):
            return "invalid"
        if name == "reset":
            if args:
                return "invalid"
        else:
            script = args.get("script")
            seconds = args.get("seconds", 10)
            if (set(args) - {"script", "seconds"} or not isinstance(script, str) or
                    not script.strip() or "\0" in script or len(script.encode()) > COMMAND or
                    type(seconds) is not int or not 1 <= seconds <= 15):
                return "invalid"
        # Reserve capacity before docker run. Never hold the registry lock during Docker I/O.
        with self.lock:
            if key in self.busy:
                return "busy"
            if key not in self.items:
                if name == "reset":
                    return {"workspaceReset": True}
                if len(self.busy | self.items.keys()) >= LIMIT:
                    return "full"
            self.busy.add(key)
        try:
            if name == "reset":
                self.drop(key)
                return {"workspaceReset": True}
            if key in self.items:
                cid, last = self.items[key]
                if time.monotonic() - last > IDLE or not docker("ps", "-q", "--filter", "id=" + cid):
                    self.drop(key)
            created = key not in self.items
            cid = self.create(key) if created else self.items[key][0]
            try:
                result = run_script(cid, script, seconds)
            except Exception:
                self.drop(key)
                raise
            if result.get("workspaceReset"):
                self.drop(key)
            else:
                with self.lock:
                    self.items[key] = (cid, time.monotonic())
            return {"newWorkspace": created, **result}
        finally:
            with self.lock:
                self.busy.remove(key)


class SandboxServer(ThreadingHTTPServer):
    daemon_threads = False

    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(5)
        if self.tls:
            sock = self.tls.wrap_socket(sock, server_side=True, do_handshake_on_connect=False)
        return sock, addr


class Handler(BaseHTTPRequestHandler):
    def handle(self):
        try:
            super().handle()
        except (ssl.SSLError, ConnectionError, TimeoutError):
            pass

    def log_message(self, *_):
        pass

    def respond(self, status, payload=None):
        data = json.dumps(payload, ensure_ascii=False).encode() if payload is not None else b""
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        self.connection.settimeout(5)
        if self.path != "/mcp" or "Origin" in self.headers:
            return self.respond(403)
        if not hmac.compare_digest(self.headers.get("Authorization", "").encode("latin1"), self.server.auth):
            return self.respond(401)
        try:
            n = int(self.headers.get("Content-Length", "-1"))
            if not 0 < n <= 131072 or "Transfer-Encoding" in self.headers:
                return self.respond(413)
            msg = json.loads(self.rfile.read(n))
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                return self.respond(400)
            method = msg.get("method")
            if method == "notifications/initialized":
                return self.respond(202)
            if type(msg.get("id")) not in (int, str):
                return self.respond(400)
            reply = {"jsonrpc": "2.0", "id": msg["id"]}
            if method == "initialize":
                result = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
                          "serverInfo": {"name": "qq-sandbox", "version": "1.0.0"}}
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                key = self.headers.get("X-QQ-Workspace", "")
                if not re.fullmatch("[a-f0-9]{64}", key):
                    return self.respond(403)
                params = msg.get("params")
                if not isinstance(params, dict):
                    return self.respond(400)
                try:
                    value = self.server.pool.call(key, params.get("name"), params.get("arguments", {}))
                except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                    print("Sandbox Docker error:", type(exc).__name__, flush=True)
                    value = "unavailable"
                failed = isinstance(value, str)
                text = value if failed else json.dumps(value, ensure_ascii=False)
                result = {"content": [{"type": "text", "text": text}], "isError": failed}
            elif method == "ping":
                result = {}
            else:
                return self.respond(200, {**reply, "error": {"code": -32601, "message": "Unknown method"}})
            self.respond(200, {**reply, "result": result})
        except (ValueError, RecursionError, UnicodeError):
            self.respond(400)


def serve():
    import signal
    token = os.environ.pop("QQ_AGENT_MCP_SANDBOX", "")
    if not re.fullmatch("[a-f0-9]{64}", token):
        raise SystemExit("Set QQ_AGENT_MCP_SANDBOX to 32 random bytes in lowercase hex")
    if not re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9./:@_-]+", IMAGE):
        raise SystemExit("Invalid SANDBOX_IMAGE")
    docker("image", "inspect", "--format", "{{.Id}}", IMAGE)
    pool = Workspaces()
    host = ipaddress.IPv4Address(os.environ.get("SANDBOX_BIND", "127.0.0.1"))
    tls = None
    if not host.is_loopback or os.environ.get("SANDBOX_CERT"):
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        tls.minimum_version = ssl.TLSVersion.TLSv1_2
        tls.load_cert_chain(os.environ["SANDBOX_CERT"], os.environ["SANDBOX_KEY"])
    with SandboxServer((str(host), int(os.environ.get("SANDBOX_PORT", 8765))), Handler) as server:
        server.tls = tls
        server.pool = pool
        server.auth = ("Bearer " + token).encode()
        server.timeout = 1
        stopping = threading.Event()
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: stopping.set())
        print(f"QQ sandbox MCP listening on {host}:{server.server_port}", flush=True)
        next_gc = time.monotonic() + 60
        try:
            while not stopping.is_set():
                server.handle_request()
                if time.monotonic() >= next_gc:
                    pool.prune()
                    next_gc = time.monotonic() + 60
        finally:
            server.server_close()
            pool.prune(all_items=True)


if __name__ == "__main__":
    serve()
