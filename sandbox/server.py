"""TLS or loopback MCP endpoint. Run under a dedicated Linux user with rootless Docker."""
import hashlib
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

from zipline_upload import Zipline, relative_path

ZIPLINE = Zipline()
IMAGE = os.environ.get("SANDBOX_IMAGE", "python:3.13-slim-bookworm")
NETWORK = os.environ.get("SANDBOX_NETWORK", "none")
if NETWORK != "none" and (NETWORK in ("host", "bridge", "default") or
                          not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", NETWORK)):
    raise SystemExit("SANDBOX_NETWORK must be none or a dedicated Docker bridge name")


def positive(name, default):
    value = os.environ.get(name, str(default))
    if not re.fullmatch(r"[1-9][0-9]{0,8}", value):
        raise SystemExit(f"{name} must be a positive integer")
    return int(value)


LIMIT = positive("SANDBOX_MAX_CONTAINERS", 4)
CPUS = os.environ.get("SANDBOX_CPUS", "0.5")
if not re.fullmatch(r"(0|[1-9][0-9]{0,4})([.][0-9]{1,3})?", CPUS) or float(CPUS) < 0.01:
    raise SystemExit("SANDBOX_CPUS must be a decimal >= 0.01")
MEMORY = positive("SANDBOX_MEMORY_MB", 256)
PIDS = positive("SANDBOX_PIDS", 64)
TMP = positive("SANDBOX_TMP_MB", 16)
SHM = positive("SANDBOX_SHM_MB", 8)
NOFILE = positive("SANDBOX_NOFILE", 256)


DEFAULT_SECONDS = positive("SANDBOX_DEFAULT_SECONDS", 60)
MAX_SECONDS = positive("SANDBOX_MAX_SECONDS", 600)
IDLE = positive("SANDBOX_IDLE_SECONDS", 3600)
LIFETIME = positive("SANDBOX_LIFETIME_SECONDS", 86400)
if DEFAULT_SECONDS > MAX_SECONDS:
    raise SystemExit("SANDBOX_DEFAULT_SECONDS cannot exceed SANDBOX_MAX_SECONDS")

OUTPUT = 12000
COMMAND = 32768
SESSION = secrets.token_hex(8)
network_mode = "离线" if NETWORK == "none" else "联网"
TOOLS = [
    {"name": "exec", "description": f"在当前聊天专用的{network_mode} Linux 沙盒执行 Bash，可用 python3。每次从 /work 启动，/work 文件长期保留，/tmp 和进程随容器回收。超时或输出超限只停止容器。返回退出码和合并输出。",
     "inputSchema": {"type": "object", "additionalProperties": False, "required": ["script"],
                     "properties": {"script": {"type": "string", "minLength": 1, "maxLength": COMMAND},
                                    "seconds": {"type": "integer", "minimum": 1, "maximum": MAX_SECONDS, "default": DEFAULT_SECONDS}}}},
    {"name": "reset", "description": "停止当前聊天的容器并清空 /tmp，保留 /work 中的所有文件。下次执行时重新启动。",
     "inputSchema": {"type": "object", "additionalProperties": False, "properties": {}}},
]


if ZIPLINE.enabled:
    TOOLS.append({
        "name": "zipline_upload",
        "description": f"上传当前工作区文件到 Zipline，最大 {ZIPLINE.mb} MiB。",
        "inputSchema": {"type": "object", "additionalProperties": False,
                        "properties": {"path": {"type": "string"}}, "required": ["path"]},
    })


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
        return {"error": reason, "containerReset": True, "workspaceReset": False}
    return {"exitCode": proc.returncode, "output": output.decode("utf-8", "replace")}


class Workspaces:
    def __init__(self):
        self.items = {}
        self.busy = set()
        self.lock = threading.Lock()

    def drop(self, key):
        if key in self.items:
            cid, _, _ = self.items[key]
            try:
                docker("rm", "-f", cid)
            except (RuntimeError, subprocess.TimeoutExpired):
                # Auto-remove may have already destroyed it. Keep tracking on daemon failure.
                if docker("ps", "-aq", "--no-trunc", "--filter", "id=" + cid):
                    raise
            with self.lock:
                del self.items[key]

    def expired(self, key):
        _, last, started = self.items[key]
        now = time.monotonic()
        return now - last >= IDLE or now - started >= LIFETIME

    def prune(self, all_items=False):
        with self.lock:
            keys = list(self.items)
        for key in keys:
            with self.lock:
                if key in self.busy or key not in self.items:
                    continue
                if not all_items and not self.expired(key):
                    continue
                self.busy.add(key)
            try:
                self.drop(key)
            finally:
                with self.lock:
                    self.busy.remove(key)

    def create(self, key):
        # Hash the opaque MCP workspace ID again so Docker listings do not expose it.
        volume = "qq-sandbox-" + hashlib.sha256(key.encode()).hexdigest()
        docker("volume", "create", "--label", "qq-agent.workspace=v1", volume)
        info = json.loads(docker("volume", "inspect", volume))[0]
        if (info.get("Driver") != "local" or info.get("Options") or
                (info.get("Labels") or {}).get("qq-agent.workspace") != "v1"):
            raise RuntimeError("Unexpected workspace volume")
        mount = "type=volume,src=" + volume + ",dst=/work,volume-nocopy"
        # The fixed name reserves the volume before initialization. Never start a second
        # writer if an old server crashed and its container is still running.
        cid = docker("create", "--name", volume, "--rm", "--pull=never", "--init",
                     "--label", "qq-agent.sandbox=" + SESSION, f"--network={NETWORK}",
                     "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                     "--user=65534:65534", f"--pids-limit={PIDS}", f"--cpus={CPUS}",
                     f"--memory={MEMORY}m", f"--memory-swap={MEMORY}m", "--ulimit", f"nofile={NOFILE}:{NOFILE}",
                     "--log-driver=none", f"--shm-size={SHM}m", "--env", "HOME=/work",
                     "--mount", mount,
                     "--tmpfs", f"/tmp:rw,nosuid,nodev,size={TMP}m,mode=1777",
                     # Crash fallback only. The server enforces LIFETIME between calls.
                     "--workdir=/work", "--entrypoint=/bin/sleep", IMAGE,
                     str(LIFETIME + MAX_SECONDS + 15))
        if not re.fullmatch("[a-f0-9]{64}", cid):
            raise RuntimeError("Unexpected Docker ID")
        with self.lock:
            started = time.monotonic()
            self.items[key] = (cid, started, started)
        try:
            # A new local volume is root-owned. Only change its root, never walk user files.
            docker("run", "--rm", "--pull=never", "--network=none", "--read-only",
                   "--user=0:0", "--cap-drop=ALL", "--cap-add=CHOWN",
                   "--security-opt=no-new-privileges", "--pids-limit=16", "--memory=32m",
                   "--mount", mount, "--entrypoint=/bin/chown", IMAGE, "65534:65534", "/work")
            docker("start", cid)
        except Exception:
            self.drop(key)
            raise
        return cid

    def call(self, key, name, args):
        if not isinstance(args, dict) or name not in ("exec", "reset", "zipline_upload"):
            return "invalid"
        if name == "zipline_upload":
            if not ZIPLINE.enabled or set(args) != {"path"}:
                return "invalid"
            path = relative_path(args["path"])
            if not path:
                return "file_error"
        elif name == "reset":
            if args:
                return "invalid"
        else:
            script = args.get("script")
            seconds = args.get("seconds", DEFAULT_SECONDS)
            if (set(args) - {"script", "seconds"} or not isinstance(script, str) or
                    not script.strip() or "\0" in script or len(script.encode()) > COMMAND or
                    type(seconds) is not int or not 1 <= seconds <= MAX_SECONDS):
                return "invalid"
        # Reserve capacity before docker run. Never hold the registry lock during Docker I/O.
        with self.lock:
            if key in self.busy:
                return "busy"
            if key not in self.items:
                if name == "reset":
                    return {"containerReset": True, "workspaceReset": False}
                if len(self.busy | self.items.keys()) >= LIMIT:
                    return "full"
            self.busy.add(key)
        try:
            if name == "reset":
                self.drop(key)
                return {"containerReset": True, "workspaceReset": False}
            if key in self.items:
                cid = self.items[key][0]
                if not docker("ps", "-q", "--filter", "id=" + cid) or self.expired(key):
                    self.drop(key)
            created = key not in self.items
            cid = self.create(key) if created else self.items[key][0]
            if name == "zipline_upload":
                result = ZIPLINE.upload(cid, path)
                with self.lock:
                    self.items[key] = (cid, time.monotonic(), self.items[key][2])
                return result
            try:
                result = run_script(cid, script, seconds)
            except Exception:
                self.drop(key)
                raise
            started = self.items[key][2]
            if result.get("containerReset") or time.monotonic() - started >= LIFETIME:
                result.update(containerReset=True, workspaceReset=False)
                self.drop(key)
            else:
                with self.lock:
                    self.items[key] = (cid, time.monotonic(), started)
            return {"newContainer": created, **result}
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
                          "serverInfo": {"name": "qq-sandbox", "version": "1.1.0"}}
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
    if NETWORK != "none":
        info = json.loads(docker("network", "inspect", NETWORK))[0]
        if (info.get("Name") != NETWORK or info.get("Driver") != "bridge" or
                info.get("Internal") or
                (info.get("Options") or {}).get("com.docker.network.bridge.enable_icc") != "false"):
            raise SystemExit("Use a dedicated non-internal bridge with enable_icc=false")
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
        next_gc = time.monotonic() + 1
        try:
            while not stopping.is_set():
                server.handle_request()
                if time.monotonic() >= next_gc:
                    try:
                        pool.prune()
                    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                        print("Sandbox cleanup failed:", type(exc).__name__, flush=True)
                    next_gc = time.monotonic() + 1
        finally:
            server.server_close()
            pool.prune(all_items=True)


if __name__ == "__main__":
    serve()
