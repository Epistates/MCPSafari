#!/usr/bin/env python3
"""Compare fresh stdio processes. Only --live opens tabs in Safari."""
import argparse
import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import secrets
import selectors
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


FIXTURE_ID = "mcps" + secrets.token_hex(8)


def free_ports():
    with socket.socket() as http, socket.socket() as ws:
        for sock in (http, ws):
            sock.bind(("127.0.0.1", 0))
        return [str(sock.getsockname()[1]) for sock in (http, ws)]


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(b"""<!doctype html><title>MCPSafari fixture</title>
<label>Order <input id="FIXTURE-order"></label><button id="FIXTURE-send">Submit</button>
<output id="result"></output><order-card></order-card>
<script>
const field = document.querySelector('#FIXTURE-order');
let value = '', submissions = 0;
field.oninput = () => value = field.value;
document.querySelector('#FIXTURE-send').onclick = () => {
  submissions++;
  document.querySelector('#result').textContent = value + ' submitted ' + submissions;
};
document.querySelector('order-card').attachShadow({mode:'closed'}).innerHTML =
  '<button>Inspect component</button>';
</script>""".replace(b"FIXTURE", FIXTURE_ID.encode()))


@contextlib.contextmanager
def fixture(live):
    if not live:
        yield None
        return
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def workflow(call, origin, peer):
    def tool(name, **params):
        result = call("tools/call", {"name": name, "arguments": params})
        if result.get("isError"):
            code = result.get("structuredContent", {}).get("code", "tool error")
            raise RuntimeError(f"{name} failed ({code})")
        return result

    opened = tool("safari_new_tab" if peer else "tabs_create", url=origin + "/")
    if peer:
        info = json.loads(opened["content"][0]["text"])
        if not info.get("receipt") and info.get("via") != "applescript":
            raise RuntimeError("No session-local tab identity")
        target = {"receipt": info["receipt"]} if info.get("receipt") else {}
    else:
        target = {"tabId": opened["structuredContent"]["tab"]["id"]}
    try:
        tool("safari_wait_for" if peer else "wait", selector=f"#{FIXTURE_ID}-order", **target)
        snapshot = tool("safari_snapshot" if peer else "snapshot", **target)
        if peer:
            tool("safari_fill", selector=f"#{FIXTURE_ID}-order", value="MCPSafari", **target)
        else:
            tool("form_input", fields={f"#{FIXTURE_ID}-order": "MCPSafari"}, **target)
        tool("safari_click" if peer else "click", selector=f"#{FIXTURE_ID}-send", **target)
        result = tool("safari_read_page" if peer else "read_page", **target)
        if b"MCPSafari submitted 1" not in encode(result):
            raise RuntimeError("Form readback did not confirm one submission")
        return {"closedRootVisible": b"Inspect component" in encode(snapshot),
                "snapshotBytes": len(encode(snapshot))}
    finally:
        tool("safari_close_tab" if peer else "close_tab", **target)


def finish(process):
    process.stdin.close()
    deadline = time.monotonic() + 5
    while True:
        pid, status, usage = os.wait4(process.pid, os.WNOHANG)
        if pid:
            process.returncode = os.waitstatus_to_exitcode(status)
            return usage
        if time.monotonic() >= deadline:
            process.kill()
            process.wait()
            raise TimeoutError("Server did not exit after EOF")
        time.sleep(0.01)


def measure(command, mode, origin, encoder):
    peer = mode == "reference"
    with tempfile.TemporaryDirectory(prefix="mcps-compare-") as root, \
            selectors.DefaultSelector() as selector, tempfile.TemporaryFile() as errors:
        env = {key: os.environ[key] for key in ("PATH", "LANG", "TMPDIR", "USER") if key in os.environ}
        if not origin or peer:
            env.update(HOME=root, MCP_SAFARI_TOKEN_ROOT=root)
            env["SAFARI_MCP_BRIDGE_PORT"], env["SAFARI_MCP_BRIDGE_WS_PORT"] = free_ports()
        else:
            env.update(MCP_SAFARI_MODE="owned", MCP_SAFARI_ORIGINS=origin)
        if not peer:
            env.update(MCP_SAFARI_CATALOG=mode)
        start = time.monotonic()
        process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=errors, env=env, cwd=root)
        selector.register(process.stdout, selectors.EVENT_READ)
        pending = bytearray()
        sequence = 0

        def call(method, params):
            nonlocal sequence
            sequence += 1
            request = {"jsonrpc": "2.0", "method": method, "params": params}
            notify = method.startswith("notifications/")
            if not notify:
                request["id"] = sequence
            process.stdin.write(encode(request) + b"\n")
            process.stdin.flush()
            deadline = time.monotonic() + 30
            while not notify:
                while b"\n" not in pending:
                    if not selector.select(max(0, deadline - time.monotonic())):
                        raise TimeoutError(method)
                    chunk = os.read(process.stdout.fileno(), 65536)
                    if not chunk or len(pending) > 16 << 20:
                        raise RuntimeError(f"{mode} exited or exceeded response size during {method}")
                    pending.extend(chunk)
                line, _, rest = pending.partition(b"\n")
                pending[:] = rest
                reply = json.loads(line)
                if reply.get("id") == sequence:
                    if "error" in reply:
                        raise RuntimeError(f"{mode} rejected {method}")
                    return reply["result"]

        try:
            init = call("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                                      "clientInfo": {"name": "compare", "version": "1"}})
            initialized = time.monotonic()
            call("notifications/initialized", {})
            tools = call("tools/list", {})["tools"]
            listed = time.monotonic()
            row = {"initializeMs": (initialized - start) * 1000, "readyMs": (listed - start) * 1000,
                   "tools": len(tools), "catalogBytes": len(encode(tools))}
            if origin:
                try:
                    row.update(workflow(call, origin, peer))
                    row["completed"] = 1
                except (RuntimeError, TimeoutError, KeyError, ValueError) as error:
                    print(f"{mode}: {error}", file=sys.stderr)
                    row["completed"] = 0
                row["workflowMs"] = (time.monotonic() - listed) * 1000
        finally:
            usage = finish(process)
            process.stdout.close()
        if process.returncode:
            raise RuntimeError(f"{mode} exited with status {process.returncode}")
        row.update(cpuMs=(usage.ru_utime + usage.ru_stime) * 1000,
                   peakMiB=usage.ru_maxrss / (1048576 if sys.platform == "darwin" else 1024))
        if encoder:
            row["catalogTokens"] = len(encoder.encode_ordinary(encode(tools).decode()))
        return init["serverInfo"], row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", nargs="?", type=Path,
                        help="Optional safari-mcp checkout with dependencies installed. Omit to measure MCPSafari alone.")
    parser.add_argument("--binary", type=Path, default=Path("MCPServer/.build/release/MCPSafari"))
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--tokens", action="store_true", help="Use tiktoken o200k_base for catalog JSON")
    parser.add_argument("--live", action="store_true", help="Open local fixtures in real Safari")
    args = parser.parse_args()
    if args.live and args.reference is None:
        parser.error("--live requires a reference checkout")
    if args.runs < 1:
        parser.error("Use at least one run")
    encoder = None
    if args.tokens:
        import tiktoken
        encoder = tiktoken.get_encoding("o200k_base")
    commands = {mode: [str(args.binary.resolve()), "--port", "0"] for mode in ["full", "core", "compact"]}
    if args.reference is not None:
        commands["reference"] = [shutil.which("node") or "node", str(args.reference.resolve() / "index.js")]
    if args.live:
        commands = {k: v for k, v in commands.items() if k in ("full", "reference")}
    rows = {key: [] for key in commands}
    reports = {}
    with fixture(args.live) as origin:
        for i in range(args.runs):
            modes = list(commands)
            offset = i % len(modes)
            for mode in modes[offset:] + modes[:offset]:
                info, row = measure(commands[mode], mode, origin, encoder)
                rows[mode].append(row)
                reports[mode] = dict(server=info, runs=rows[mode])
    for mode, samples in rows.items():
        for key in ("readyMs", "initializeMs", "cpuMs", "peakMiB", "workflowMs"):
            if key in samples[0]:
                values = sorted(sample[key] for sample in samples)
                reports[mode][key] = {"median": statistics.median(values),
                                      "p95": values[math.ceil(0.95 * len(values)) - 1]}
    print(json.dumps(reports, indent=2))
    if any(row.get("completed") == 0 for samples in rows.values() for row in samples):
        sys.exit(1)


if __name__ == "__main__":
    main()
