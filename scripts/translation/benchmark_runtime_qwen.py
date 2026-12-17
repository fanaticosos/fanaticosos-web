#!/usr/bin/env python3
"""Measure Qwen generation speed under one thread and NUMA configuration.

The translation unit asks for 12 threads on a host with 6 physical cores
across 2 NUMA sockets, with no --numa flag. None of that was chosen from a
measurement, and a 90-minute job is long enough that guessing is expensive.

This drives llama-server, the same runtime production uses, and reads
llama.cpp's own timings from the /completion response rather than inferring
a rate from wall time. One run measures one configuration; the caller runs
it once per variant and compares.

An earlier version of this script drove llama-cli through a pipe that Python
buffered in memory. The generation did not stop where it was told and the
buffer grew until the OOM killer took it at 16 GB. Hence: the server, a
bounded request, and output on disk rather than in a pipe.
"""

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from qwen_runtime import QwenServer, resolve_server  # noqa: E402

# A real paragraph from the acceptance fixture: the prose the model actually
# has to translate, not a synthetic prompt.
PROMPT = (
    "Traduce al inglés, conservando el formato Markdown y los nombres propios:\n\n"
    "Los Bears salieron del Hard Rock Stadium con otra victoria, la octava "
    "consecutiva, y mantuvieron su paso perfecto de 10-0 contra rivales ajenos "
    "a la NFC Norte. El resultado colocó a Chicago con marca de 11-2 y lo "
    "mantuvo dentro de la pelea por el primer puesto de la Conferencia Nacional.\n"
)


def measure(port: int, output_tokens: int, timeout: float) -> dict:
    """One bounded completion, returning llama.cpp's own timing block."""
    payload = json.dumps({
        "prompt": PROMPT,
        "n_predict": output_tokens,
        "temperature": 0,
        "top_k": 1,
        "seed": 0,
        # No stop sequences: the point is to generate exactly output_tokens,
        # so the rate is not distorted by an early finish.
        "stop": [],
        "cache_prompt": False,
        "stream": False,
        "timings_per_token": False,
    }).encode("utf-8")
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/completion",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--llama-cli", required=True, help="Used to locate llama-server beside it.")
    parser.add_argument("--llama-server", default=None)
    parser.add_argument("--model-file", required=True)
    parser.add_argument("--threads", type=int, required=True)
    parser.add_argument("--numa", choices=["distribute", "isolate"], default=None)
    parser.add_argument("--output-tokens", type=int, default=128)
    parser.add_argument("--context", type=int, default=2048)
    parser.add_argument("--label", required=True)
    parser.add_argument("--output", required=True)
    arguments = parser.parse_args()

    output_path = Path(arguments.output)
    if output_path.exists():
        print(f"STOP: benchmark output already exists: {output_path}", file=sys.stderr)
        return 1
    model_file = Path(arguments.model_file)
    if not model_file.is_file():
        print(f"STOP: model file is missing: {model_file}", file=sys.stderr)
        return 1

    server_binary = resolve_server(
        Path(arguments.llama_cli),
        Path(arguments.llama_server) if arguments.llama_server else None,
    )
    extra_args = ("--numa", arguments.numa) if arguments.numa else ()

    record: dict = {
        "schemaVersion": 1,
        "label": arguments.label,
        "threads": arguments.threads,
        "numa": arguments.numa or "none",
        "outputTokens": arguments.output_tokens,
        "context": arguments.context,
    }

    # Match the thread count under test rather than inheriting the unit's 12.
    os.environ["OMP_NUM_THREADS"] = str(arguments.threads)

    started = time.monotonic()
    try:
        with QwenServer(
            server_binary,
            model_file,
            threads=arguments.threads,
            context=arguments.context,
            log_path=output_path.with_suffix(".server.log"),
            extra_args=extra_args,
        ) as server:
            record["modelLoadSeconds"] = round(time.monotonic() - started, 2)
            # Generous ceiling: the unit's RuntimeMaxSec is the real bound.
            body = measure(server.port, arguments.output_tokens, timeout=1800)
    except Exception as error:  # noqa: BLE001 - the record must survive any failure
        record["error"] = f"{type(error).__name__}: {error}"
        record["wallSeconds"] = round(time.monotonic() - started, 2)
        output_path.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"STOP: {record['error']}; see {output_path}", file=sys.stderr)
        return 1

    timings = body.get("timings", {})
    record.update({
        "wallSeconds": round(time.monotonic() - started, 2),
        "promptTokens": timings.get("prompt_n"),
        "promptTokensPerSecond": timings.get("prompt_per_second"),
        "predictedTokens": timings.get("predicted_n"),
        "predictedTokensPerSecond": timings.get("predicted_per_second"),
        "stopReason": body.get("stop_type") or body.get("stopped_limit"),
        "sample": (body.get("content") or "")[:400],
    })
    output_path.write_text(json.dumps(record, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    rate = record["predictedTokensPerSecond"]
    if not rate:
        print(f"STOP: no generation timing was reported; see {output_path}", file=sys.stderr)
        return 1
    print(
        f"PASS: {arguments.label} threads={arguments.threads} numa={record['numa']} "
        f"generacion={rate:.2f} tok/s carga={record['modelLoadSeconds']}s total={record['wallSeconds']}s"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
