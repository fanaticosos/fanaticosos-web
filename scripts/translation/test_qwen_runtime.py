#!/usr/bin/env python3
"""Prove the model is loaded once per job and the server never outlives it."""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

from qwen_runtime import QwenServer, resolve_server

FAKE_SERVER = textwrap.dedent(
    '''\
    #!/usr/bin/env python3
    """Stand-in for llama-server: records every start and answers completions."""
    import json, os, sys
    from http.server import BaseHTTPRequestHandler, HTTPServer

    port = int(sys.argv[sys.argv.index("--port") + 1])
    record = os.environ["FAKE_SERVER_RECORD"]
    with open(record, "a", encoding="utf-8") as handle:
        handle.write(" ".join(sys.argv[1:]) + "\\n")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            body = b'{"status":"ok"}'
            self.send_response(200 if self.path == "/health" else 404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            with open(record + ".requests", "a", encoding="utf-8") as handle:
                handle.write(json.dumps(payload) + "\\n")
            body = json.dumps({"content": "completion for " + payload["prompt"][:16]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    HTTPServer(("127.0.0.1", port), Handler).serve_forever()
    '''
)


def process_is_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


class QwenRuntimeTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory(prefix="qwen-runtime-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.record = self.root / "starts.log"
        os.environ["FAKE_SERVER_RECORD"] = str(self.record)
        self.addCleanup(os.environ.pop, "FAKE_SERVER_RECORD", None)
        self.server_binary = self.root / "llama-server"
        self.server_binary.write_text(FAKE_SERVER.replace("#!/usr/bin/env python3", f"#!{sys.executable}"))
        self.server_binary.chmod(self.server_binary.stat().st_mode | stat.S_IXUSR)
        self.model = self.root / "model.gguf"
        self.model.write_bytes(b"not a real model")

    def starts(self) -> int:
        return len(self.record.read_text().splitlines()) if self.record.exists() else 0

    def requests(self) -> list[dict]:
        path = Path(str(self.record) + ".requests")
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def server(self) -> QwenServer:
        return QwenServer(
            self.server_binary, self.model, threads=2, context=512,
            log_path=self.root / "server.log", ready_timeout=30,
        )

    # -- discovery ---------------------------------------------------------
    def test_server_resolves_beside_llama_cli(self) -> None:
        cli = self.root / "llama-cli"
        cli.write_text("")
        self.assertEqual(resolve_server(cli), self.server_binary)

    def test_missing_server_fails_before_the_model_is_touched(self) -> None:
        empty = Path(self.directory.name) / "empty"
        empty.mkdir()
        with self.assertRaises(ValueError) as caught:
            resolve_server(empty / "llama-cli")
        self.assertIn("llama-server", str(caught.exception))

    def test_non_executable_server_is_rejected(self) -> None:
        plain = self.root / "plain"
        plain.mkdir()
        (plain / "llama-server").write_text("")
        with self.assertRaises(ValueError):
            resolve_server(plain / "llama-cli")

    # -- the defect this replaces -----------------------------------------
    def test_model_is_loaded_once_for_every_batch(self) -> None:
        with self.server() as server:
            outputs = [server.complete(f"batch {index}", 32) for index in range(5)]
        self.assertEqual(len(outputs), 5)
        self.assertEqual(server.calls, 5)
        self.assertEqual(self.starts(), 1, "the model must not reload for each batch")

    def test_greedy_and_cached_parameters_are_sent(self) -> None:
        with self.server() as server:
            server.complete("first", 64)
            server.complete("second", 64)
        sent = self.requests()
        self.assertEqual(len(sent), 2)
        for payload in sent:
            self.assertEqual(payload["temperature"], 0)
            self.assertEqual(payload["top_k"], 1)
            self.assertEqual(payload["seed"], 0)
            self.assertTrue(payload["cache_prompt"], "the repeated prefix must be cached")
            self.assertEqual(payload["n_predict"], 64)
            self.assertIn("<|im_end|>", payload["stop"],
                          "the turn must stop at the end of the answer, as --single-turn did")

    # -- lifecycle ---------------------------------------------------------
    def test_server_is_stopped_when_the_job_finishes(self) -> None:
        with self.server() as server:
            server.complete("only", 16)
            pid = server.process.pid
        self.assertFalse(process_is_alive(pid), "the server must not outlive the job")

    def test_server_is_stopped_when_the_job_fails(self) -> None:
        pid = None
        with self.assertRaises(RuntimeError):
            with self.server() as server:
                pid = server.process.pid
                raise RuntimeError("translation failed")
        self.assertIsNotNone(pid)
        for _ in range(50):
            if not process_is_alive(pid):
                break
            time.sleep(0.1)
        self.assertFalse(process_is_alive(pid), "a failed job must not leak the server")

    def test_completion_after_close_is_refused(self) -> None:
        server = self.server().start()
        server.close()
        with self.assertRaises(RuntimeError):
            server.complete("anything", 16)

    def test_unready_server_raises_instead_of_hanging(self) -> None:
        silent = self.root / "silent-server"
        silent.write_text(f"#!{sys.executable}\nimport time\ntime.sleep(60)\n")
        silent.chmod(silent.stat().st_mode | stat.S_IXUSR)
        server = QwenServer(silent, self.model, threads=1, context=128, ready_timeout=2)
        with self.assertRaises(TimeoutError):
            server.start()
        self.assertIsNone(server.process, "a server that never became ready must be cleaned up")


if __name__ == "__main__":
    unittest.main()
