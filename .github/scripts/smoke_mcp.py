#!/usr/bin/env python3
"""Exercise stdio initialization, discovery and bridge status without Safari."""
import json
import resource
import os
import selectors
import subprocess
import sys
import tempfile
import time


def smoke(binary: str, *, measure: bool = False) -> None:
    # File-backed stderr avoids a full pipe blocking the server. The token files go
    # to a directory of their own: a running Safari extension finds a server by the
    # ones in the standard location and would dial this one.
    with tempfile.TemporaryFile(mode="w+") as errors, \
            tempfile.TemporaryDirectory(prefix="mcpsafari-smoke-") as token_root:
        started = time.monotonic()
        process = subprocess.Popen(
            [binary, "--port", "0"], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=errors, text=True, bufsize=1,
            env={**{k: v for k, v in os.environ.items() if not k.startswith("MCP_SAFARI_")},
                 "MCP_SAFARI_TOKEN_ROOT": token_root},
        )
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)

        def send(message):
            process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
            process.stdin.flush()

        def request(identifier, method, params):
            send({"id": identifier, "method": method, "params": params})
            deadline = time.monotonic() + 15
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise RuntimeError(f"Timed out awaiting {method}")
                line = process.stdout.readline()
                if not line:
                    errors.seek(0)
                    raise RuntimeError(f"Server exited during {method}: {errors.read()}")
                reply = json.loads(line)
                if reply.get("id") == identifier:
                    if "error" in reply:
                        raise RuntimeError(f"{method}: {reply['error']}")
                    return reply["result"]

        try:
            initialized = request(1, "initialize", {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": "mcpsafari-smoke", "version": "1.0"},
            })
            ready = time.monotonic()
            assert initialized["serverInfo"]["name"] == "mcp-safari"
            send({"method": "notifications/initialized"})
            listing = request(2, "tools/list", {})
            discovered = time.monotonic()
            assert {"status", "snapshot", "tabs_context"} <= {tool["name"] for tool in listing["tools"]}
            result = request(3, "tools/call", {"name": "status", "arguments": {}})
            assert not result.get("isError")
            status = json.loads(result["content"][0]["text"])
            assert status["listener"] == "listening", status
            assert status["requestedPort"] == 0 and status["port"] > 0, status
            assert status["tokenFileSecure"] is True, status
            assert status["tokenRootOverride"] == token_root, status
            checked = time.monotonic()
            if not measure:
                print(f"MCP initialize, tools/list, status passed on loopback port {status['port']}")
        finally:
            selector.close()
            process.stdin.close()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            process.stdout.close()
        if measure:
            if process.returncode:
                raise RuntimeError(f"Unexpected exit {process.returncode}")
            # One fresh Python interpreter and one server per measurement.
            # CPU and RSS span the whole host lifetime, including shutdown.
            usage = resource.getrusage(resource.RUSAGE_CHILDREN)
            print(json.dumps({
                "initializeMs": round((ready - started) * 1000, 2),
                "discoveryMs": round((discovered - started) * 1000, 2),
                "statusMs": round((checked - started) * 1000, 2),
                "cpuMs": round((usage.ru_utime + usage.ru_stime) * 1000, 2),
                "peakRSSKiB": round(usage.ru_maxrss / 1024 if sys.platform == "darwin" else usage.ru_maxrss),
            }))


if __name__ == "__main__":
    smoke(sys.argv[1], measure="--measure" in sys.argv[2:])
