#!/usr/bin/env python3
"""Measure Qwen generation speed under one thread and NUMA configuration.

The translation unit asks for 12 threads on a host with 6 physical cores
across 2 NUMA sockets, with no --numa flag. Whether that is the right
setting has never been measured; this makes it measurable.

One run answers one configuration. The caller runs it once per variant and
compares. It generates a fixed token count from a fixed prompt with
temperature 0 and a fixed seed, so the only thing that differs between runs
is the configuration under test.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time

# A real paragraph from the acceptance fixture: representative of the prose
# the model actually has to translate, not a synthetic prompt.
PROMPT = (
    "Traduce al inglés, conservando el formato Markdown y los nombres propios:\n\n"
    "Los Bears salieron del Hard Rock Stadium con otra victoria, la octava "
    "consecutiva, y mantuvieron su paso perfecto de 10-0 contra rivales ajenos "
    "a la NFC Norte. El resultado colocó a Chicago con marca de 11-2 y lo "
    "mantuvo dentro de la pelea por el primer puesto de la Conferencia Nacional.\n"
)

# llama.cpp prints, on stderr: "eval time = 123.45 ms / 128 runs ( 0.96 ms per token, 1.04 tokens per second)"
TIMING = re.compile(
    r"^llama_perf_context_print:\s+(?P<stage>prompt eval time|eval time)\s*=\s*"
    r"(?P<ms>[0-9.]+)\s*ms\s*/\s*(?P<count>\d+)\s*(?:tokens|runs)"
    r".*?(?P<rate>[0-9.]+)\s*tokens per second",
    re.MULTILINE,
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--llama-cli", required=True)
    parser.add_argument("--model-file", required=True)
    parser.add_argument("--threads", type=int, required=True)
    parser.add_argument("--numa", choices=["distribute", "isolate", "numactl"], default=None)
    parser.add_argument("--generate-tokens", type=int, default=160)
    parser.add_argument("--context", type=int, default=2048)
    parser.add_argument("--label", required=True)
    parser.add_argument("--output", required=True)
    arguments = parser.parse_args()

    if not os.access(arguments.llama_cli, os.X_OK):
        print(f"STOP: llama-cli is not executable: {arguments.llama_cli}", file=sys.stderr)
        return 1
    if not os.path.isfile(arguments.model_file):
        print(f"STOP: model file is missing: {arguments.model_file}", file=sys.stderr)
        return 1
    if os.path.exists(arguments.output):
        print(f"STOP: benchmark output already exists: {arguments.output}", file=sys.stderr)
        return 1

    command = [
        arguments.llama_cli,
        "--model", arguments.model_file,
        "--threads", str(arguments.threads),
        "--ctx-size", str(arguments.context),
        "--n-predict", str(arguments.generate_tokens),
        "--temp", "0",
        "--top-k", "1",
        "--seed", "0",
        "--no-conversation",
        "--prompt", PROMPT,
    ]
    if arguments.numa:
        command += ["--numa", arguments.numa]

    # Match the thread count under test rather than inheriting the unit's 12.
    environment = {**os.environ, "OMP_NUM_THREADS": str(arguments.threads), "NO_COLOR": "1"}

    started = time.monotonic()
    completed = subprocess.run(command, capture_output=True, text=True, env=environment, check=False)
    wall_seconds = round(time.monotonic() - started, 2)

    rates = {}
    for match in TIMING.finditer(completed.stderr):
        key = "promptTokensPerSecond" if match.group("stage") == "prompt eval time" else "evalTokensPerSecond"
        rates[key] = float(match.group("rate"))
        rates["evalTokens" if key.startswith("eval") else "promptTokens"] = int(match.group("count"))

    result = {
        "schemaVersion": 1,
        "label": arguments.label,
        "threads": arguments.threads,
        "numa": arguments.numa or "none",
        "generateTokens": arguments.generate_tokens,
        "context": arguments.context,
        "wallSeconds": wall_seconds,
        "exitCode": completed.returncode,
        **rates,
        "stderrTail": completed.stderr[-4000:],
    }

    with open(arguments.output, "w", encoding="utf-8") as handle:
        handle.write(json.dumps(result, indent=2, ensure_ascii=False) + "\n")

    if completed.returncode != 0:
        print(f"STOP: llama-cli exited {completed.returncode}; see {arguments.output}", file=sys.stderr)
        return 1
    if "evalTokensPerSecond" not in result:
        print(f"STOP: no generation timing was reported; see {arguments.output}", file=sys.stderr)
        return 1

    print(
        f"PASS: {arguments.label} threads={arguments.threads} numa={result['numa']} "
        f"eval={result['evalTokensPerSecond']} tok/s wall={wall_seconds}s"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
