#!/usr/bin/env python3
"""Job-scoped llama.cpp runtime: the model is loaded once and serves every batch.

The approved integration requirements forbid a persistent model listener. This
runtime is not one. It binds to 127.0.0.1 on an ephemeral port, exists only for
the duration of a single bounded translation job, and is terminated together
with its whole process group on every exit path, including an exception and a
systemd stop. The unit's KillMode=control-group remains the outer guarantee.

The defect this replaces: the previous runner started llama-cli once per prompt,
so an 8B model was reloaded for every batch, every correction prompt and every
half of a split batch.
"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

HOST = "127.0.0.1"
SERVER_NAME = "llama-server"
# llama-cli needed --single-turn because llama.cpp stayed available for another
# conversational turn after answering (TRANSLATION_BENCHMARK.md). The server
# needs the same guard: without it the model closes its JSON and keeps writing
# until n_predict is spent, which on CPU costs the rest of the runtime ceiling.
STOP_SEQUENCES = ["<|im_end|>", "<|im_start|>"]
READY_TIMEOUT_SECONDS = 900
READY_POLL_SECONDS = 1.0
SHUTDOWN_GRACE_SECONDS = 20
# No inner request timeout by default. systemd's RuntimeMaxSec plus
# KillMode=control-group is the single ceiling for a job. A second, tighter
# limit here killed a healthy generation that was still producing tokens
# (2026-12-15), which is exactly the mistake of answering slowness with a
# timeout instead of measuring it.
REQUEST_TIMEOUT_SECONDS: float | None = None


def resolve_server(llama_cli: Path, explicit: Path | None = None) -> Path:
    """llama-server ships beside llama-cli in a pinned llama.cpp release.

    Fails before the model is touched, so a missing binary costs seconds rather
    than an entire runtime ceiling.
    """
    candidate = Path(explicit) if explicit is not None else Path(llama_cli).parent / SERVER_NAME
    if not candidate.is_file():
        raise ValueError(
            f"{SERVER_NAME} was not found at {candidate}. The pinned llama.cpp "
            "release must provide it beside llama-cli, or --llama-server must name it."
        )
    if not os.access(candidate, os.X_OK):
        raise ValueError(f"{candidate} is not executable")
    return candidate


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind((HOST, 0))
        return int(probe.getsockname()[1])


class QwenServer:
    """One loaded model for one job. Use it as a context manager."""

    def __init__(
        self,
        server_binary: Path,
        model_file: Path,
        *,
        threads: int,
        context: int,
        log_path: Path | None = None,
        ready_timeout: float = READY_TIMEOUT_SECONDS,
        request_timeout: float | None = REQUEST_TIMEOUT_SECONDS,
        extra_args: tuple[str, ...] = (),
    ) -> None:
        self.server_binary = Path(server_binary)
        self.model_file = Path(model_file)
        self.threads = threads
        self.context = context
        self.log_path = Path(log_path) if log_path is not None else None
        self.ready_timeout = ready_timeout
        self.request_timeout = request_timeout
        # Extra llama-server flags, such as --numa distribute. Production
        # passes none; the benchmark uses this to measure what they are worth.
        self.extra_args = tuple(extra_args)
        self.port: int | None = None
        self.process: subprocess.Popen[bytes] | None = None
        self.calls = 0
        self.last_timings: dict = {}
        self._log_handle = None

    # -- lifecycle ---------------------------------------------------------
    def start(self) -> "QwenServer":
        if self.process is not None:
            raise RuntimeError("the model server is already running")
        self.port = free_port()
        command = [
            str(self.server_binary),
            "-m", str(self.model_file),
            "-t", str(self.threads),
            "-c", str(self.context),
            "--host", HOST,
            "--port", str(self.port),
            *self.extra_args,
        ]
        if self.log_path is not None:
            self._log_handle = self.log_path.open("wb")
            output: Any = self._log_handle
        else:
            output = subprocess.DEVNULL
        # start_new_session gives the server its own process group, so a stuck
        # child cannot survive this job the way llama-cli did on 2026-12-15.
        self.process = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            env={**os.environ, "NO_COLOR": "1", "OMP_NUM_THREADS": str(self.threads)},
        )
        try:
            self._wait_until_ready()
        except Exception:
            self.close()
            raise
        return self

    def _wait_until_ready(self) -> None:
        deadline = time.monotonic() + self.ready_timeout
        health = f"http://{HOST}:{self.port}/health"
        while time.monotonic() < deadline:
            if self.process is not None and self.process.poll() is not None:
                raise RuntimeError(
                    f"{SERVER_NAME} exited {self.process.returncode} before it became ready"
                    + (f"; see {self.log_path}" if self.log_path else "")
                )
            try:
                with urllib.request.urlopen(health, timeout=5) as response:
                    if response.status == 200:
                        return
            except (urllib.error.URLError, OSError):
                pass
            time.sleep(READY_POLL_SECONDS)
        raise TimeoutError(
            f"{SERVER_NAME} did not become ready within {self.ready_timeout:.0f}s"
        )

    def close(self) -> None:
        process, self.process = self.process, None
        if process is not None and process.poll() is None:
            self._terminate_group(process)
        if process is not None:
            process.wait()
        if self._log_handle is not None:
            self._log_handle.close()
            self._log_handle = None

    @staticmethod
    def _terminate_group(process: subprocess.Popen[bytes]) -> None:
        try:
            group = os.getpgid(process.pid)
        except OSError:
            group = None
        for send, wait in ((signal.SIGTERM, SHUTDOWN_GRACE_SECONDS), (signal.SIGKILL, 5)):
            try:
                if group is not None:
                    os.killpg(group, send)
                else:
                    process.send_signal(send)
            except OSError:
                return
            try:
                process.wait(timeout=wait)
                return
            except subprocess.TimeoutExpired:
                continue

    def __enter__(self) -> "QwenServer":
        return self.start()

    def __exit__(self, *_: object) -> None:
        self.close()

    # -- inference ---------------------------------------------------------
    def complete(self, prompt: str, output_tokens: int) -> str:
        """One greedy completion. The model stays loaded between calls."""
        if self.process is None or self.port is None:
            raise RuntimeError("the model server is not running")
        if self.process.poll() is not None:
            raise RuntimeError(
                f"{SERVER_NAME} exited {self.process.returncode} during the job"
                + (f"; see {self.log_path}" if self.log_path else "")
            )
        payload = json.dumps(
            {
                "prompt": prompt,
                "n_predict": output_tokens,
                "temperature": 0,
                "top_k": 1,
                "seed": 0,
                "stop": STOP_SEQUENCES,
                # The system block and glossary prefix repeat across batches;
                # caching them keeps prompt evaluation off the critical path.
                "cache_prompt": True,
                "stream": False,
            }
        ).encode("utf-8")
        request = urllib.request.Request(
            f"http://{HOST}:{self.port}/completion",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        started = time.perf_counter()
        try:
            with urllib.request.urlopen(request, timeout=self.request_timeout) as response:
                body = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:2000]
            raise RuntimeError(f"{SERVER_NAME} returned {error.code}: {detail}") from error
        self.calls += 1
        content = body.get("content")
        if not isinstance(content, str) or not content.strip():
            raise RuntimeError(f"{SERVER_NAME} returned an empty completion")

        # Why a call took what it took. Without the token counts and the stop
        # reason, a 90-minute job is a single opaque number: generation,
        # prompt evaluation and a model padding to the token cap all look the
        # same from outside. "generated 6144/6144 stop=limit" repeated across
        # a job says the stop sequences are not firing; "generated 480/6144
        # stop=word" says they are and the time is going somewhere else.
        timings = body.get("timings") or {}
        self.last_timings = timings
        stop_reason = body.get("stop_type") or ("limit" if body.get("stopped_limit") else "unknown")
        prompt_n = timings.get("prompt_n")
        predicted_n = timings.get("predicted_n")
        prompt_rate = timings.get("prompt_per_second") or 0.0
        predicted_rate = timings.get("predicted_per_second") or 0.0
        print(
            f"Model call {self.calls}: {time.perf_counter() - started:.1f}s"
            f" | prompt {prompt_n} tok @ {prompt_rate:.1f}/s"
            f" | generated {predicted_n}/{output_tokens} tok @ {predicted_rate:.2f}/s"
            f" | stop={stop_reason}"
            f" | {len(content)} characters",
            flush=True,
        )
        return content
