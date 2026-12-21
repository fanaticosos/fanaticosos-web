#!/usr/bin/env python3
"""Translate a validated article request with local Qwen and atomic output."""

from __future__ import annotations

import argparse
import json
import os
import re
import unicodedata
import uuid
from decimal import Decimal, InvalidOperation
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from article_contract import (
    source_revision,
    validate_translation_request,
    validate_translation_result,
)
from benchmark_opus import atomic_write_json, read_json
from benchmark_qwen import extract_translations
from qwen_runtime import QwenServer, resolve_server

ENGINE = "llama.cpp"
MODEL = "Qwen/Qwen3-8B-GGUF"
NUMBER_PATTERN = re.compile(r"(?<!\w)\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?%?(?!\w)")
WORD_PATTERN = re.compile(r"[^\W_]+", re.UNICODE)
SPANISH_MARKERS = {
    "a",
    "al",
    "con",
    "de",
    "del",
    "después",
    "el",
    "en",
    "esta",
    "este",
    "la",
    "las",
    "los",
    "más",
    "pero",
    "por",
    "para",
    "que",
    "se",
    "sin",
    "su",
    "una",
    "un",
    "y",
}


def normalized_word_variants(value: str) -> set[str]:
    normalized = "".join(
        character
        for character in unicodedata.normalize("NFKD", value.casefold())
        if not unicodedata.combining(character)
    )
    variants = {normalized}
    if len(normalized) > 3 and normalized.endswith("s"):
        variants.add(normalized[:-1])
    if len(normalized) > 4 and normalized.endswith("es"):
        variants.add(normalized[:-2])
    if len(normalized) > 5 and normalized.endswith("ing"):
        stem = normalized[:-3]
        variants.add(stem)
        variants.add(f"{stem}e")
    return variants


def glossary_term_occurs(source_term: str, source_text: str) -> bool:
    term_words = WORD_PATTERN.findall(source_term)
    source_words = WORD_PATTERN.findall(source_text)
    if not term_words or len(term_words) > len(source_words):
        return False
    term_variants = [normalized_word_variants(word) for word in term_words]
    width = len(term_words)
    for start in range(len(source_words) - width + 1):
        source_variants = [
            normalized_word_variants(word)
            for word in source_words[start : start + width]
        ]
        if all(
            expected & actual
            for expected, actual in zip(term_variants, source_variants)
        ):
            return True
    return False


def write_progress(path: "Path | None", *, stage: str, total_batches: int, completed_batches: int) -> None:
    """Publish how far the job has got, for the editor to show.

    A translation is one long silence: twenty minutes with nothing on screen
    but a spinner, and no way to tell a slow job from a stuck one. The journal
    has had the detail since 2026-12-17, but only root can read it.

    This carries counts alone. The article's prose never goes in: anyone who
    can reach the job directory could read the file, and nothing here needs
    the text to say how far along it is.

    Written atomically and never fatal: a job must not die because its
    progress file could not be written.
    """
    if path is None:
        return
    value = {
        "schemaVersion": 1,
        "stage": stage,
        "totalBatches": total_batches,
        "completedBatches": completed_batches,
        "updatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    try:
        temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.saving")
        temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o600)
        temporary.replace(path)
    except OSError:
        pass


def create_batches(
    segments: list[dict[str, Any]], max_batch_characters: int
) -> list[list[dict[str, Any]]]:
    if max_batch_characters < 1:
        raise ValueError("max batch characters must be positive")
    batches: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []
    current_characters = 0
    for segment in segments:
        size = len(segment["text"])
        if size > max_batch_characters:
            raise ValueError(
                f"{segment['id']}: segment exceeds model batch limit of "
                f"{max_batch_characters} characters"
            )
        if current and current_characters + size > max_batch_characters:
            batches.append(current)
            current = []
            current_characters = 0
        current.append(segment)
        current_characters += size
    if current:
        batches.append(current)
    return batches


def split_batch(
    segments: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split a failed model batch near its character midpoint."""
    if len(segments) < 2:
        raise ValueError("cannot split a translation batch with fewer than two segments")
    target = sum(len(segment["text"]) for segment in segments) / 2
    prefix_characters = 0
    split_at = 1
    best_distance = float("inf")
    for index, segment in enumerate(segments[:-1], start=1):
        prefix_characters += len(segment["text"])
        distance = abs(target - prefix_characters)
        if distance < best_distance:
            best_distance = distance
            split_at = index
    return segments[:split_at], segments[split_at:]


def build_prompt(
    segments: list[dict[str, Any]], glossary: dict[str, Any]
) -> str:
    combined_source = "\n".join(segment["text"] for segment in segments)
    relevant_terms = [
        term
        for term in glossary["terms"]
        if glossary_term_occurs(term["source"], combined_source)
    ]
    mappings = "\n".join(
        f"- {term['source']} = {term['target']}" for term in relevant_terms
    ) or "- No exact glossary term occurs in this batch."
    protected_values = [
        name for name in glossary["protectedNames"] if name in combined_source
    ]
    for segment in segments:
        protected_values.extend(segment.get("preserve", []))
    protected = ", ".join(dict.fromkeys(protected_values)) or "None"
    payload = json.dumps(
        [
            {"id": segment["id"], "kind": segment["kind"], "text": segment["text"]}
            for segment in segments
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return f"""<|im_start|>system
You are the English copy editor for Fanaticosos, an NFL and Chicago Bears publication.
Translate every Spanish segment into natural, publication-quality American English.
Translate the entire `text` value. Every `translation` value must be English.
Never copy a Spanish sentence or clause into the translation.
Do not add, omit, summarize, explain, or alter facts.
Preserve names, teams, scores, numbers, statistics, and Markdown punctuation.
Apply the NFL terminology mappings naturally, including grammatical inflection.
Protected names: {protected}

Terminology mappings:
{mappings}

Return only one valid JSON array.
Every array item must contain exactly two string fields named `id` and `translation`.
Return every input id exactly once and in its original order. Do not use Markdown fences.
<|im_end|>
<|im_start|>user
Translate these ordered segments:
[{{"id":"example-only","kind":"paragraph","text":"La defensa forzó un balón suelto en la zona roja."}}]
/no_think
<|im_end|>
<|im_start|>assistant
[{{"id":"example-only","translation":"The defense forced a fumble in the red zone."}}]
<|im_end|>
<|im_start|>user
Translate these ordered segments:
{payload}
/no_think
<|im_end|>
<|im_start|>assistant
"""


def build_correction_prompt(
    segment: dict[str, Any],
    glossary: dict[str, Any],
    rejected_translation: str,
    validation_error: str,
) -> str:
    prompt = build_prompt([segment], glossary)
    return prompt.replace(
        "Translate these ordered segments:\n",
        "The previous translation was rejected. Correct it using the required "
        "terminology and return only the requested JSON.\n"
        f"Rejected translation: {json.dumps(rejected_translation, ensure_ascii=False)}\n"
        f"Validation error: {json.dumps(validation_error, ensure_ascii=False)}\n\n"
        "Any protected value named by the validation error must appear verbatim "
        "in the corrected translation. Do not replace it with an equivalent phrase.\n\n"
        "Translate these ordered segments:\n",
        1,
    )


def expected_preserved_values(
    segment: dict[str, Any], protected_names: list[str]
) -> list[str]:
    source = segment["text"]
    values = list(segment.get("preserve", []))
    values.extend(name for name in protected_names if name in source)
    values.extend(NUMBER_PATTERN.findall(source))
    return list(dict.fromkeys(values))


def numeric_value_is_preserved(value: str, source: str, translation: str) -> bool:
    """Accept equivalent English number formatting and scale conversions."""
    if value in translation:
        return True
    if not re.fullmatch(r"\d+(?:[.,]\d+)?", value):
        return False

    normalized = value
    if re.fullmatch(r"\d{1,3}(?:,\d{3})+", value):
        normalized = value.replace(",", "")
    elif re.fullmatch(r"\d{1,3}(?:\.\d{3})+", value):
        normalized = value.replace(".", "")
    elif "," in value:
        normalized = value.replace(",", ".")

    try:
        number = Decimal(normalized)
    except InvalidOperation:
        return False

    plain = format(number, "f")
    if "." in plain:
        plain = plain.rstrip("0").rstrip(".")
    if re.search(rf"(?<![\d.]){re.escape(plain)}(?![\d.])", translation):
        return True

    source_tail = source[source.find(value) + len(value) :]
    if re.match(r"\s+millones?\b", source_tail, re.IGNORECASE):
        billions = number / Decimal(1000)
        if billions == billions.to_integral():
            scaled = format(billions, "f")
            if "." in scaled:
                scaled = scaled.rstrip("0").rstrip(".")
            return bool(
                re.search(
                    rf"(?<![\d.]){re.escape(scaled)}(?:\.0+)?\s+billion\b",
                    translation,
                    re.IGNORECASE,
                )
            )
    return False


def preserved_value_occurs(value: str, source: str, translation: str) -> bool:
    if value in translation:
        return True
    if (
        value == "Chicago"
        and (
            re.search(r"\bhora de Chicago\b", source, re.IGNORECASE)
            or re.search(
                r"\b\d{1,2}:\d{2}.{0,20}\bde Chicago\b",
                source,
                re.IGNORECASE,
            )
        )
        and re.search(r"\bCentral (?:Time|Standard Time|Daylight Time)\b", translation)
    ):
        return True
    return numeric_value_is_preserved(value, source, translation)


def validate_segment_translation(
    segment: dict[str, Any],
    translation: str,
    glossary: dict[str, Any],
) -> None:
    source_markers = {
        word.casefold()
        for word in WORD_PATTERN.findall(segment["text"])
        if word.casefold() in SPANISH_MARKERS
    }
    translation_markers = {
        word.casefold()
        for word in WORD_PATTERN.findall(translation)
        if word.casefold() in SPANISH_MARKERS
    }
    if len(source_markers) >= 2 and len(translation_markers) >= max(
        2, (len(source_markers) + 1) // 2
    ):
        raise ValueError(
            f"{segment['id']}: translation appears to remain Spanish"
        )
    missing = [
        value
        for value in expected_preserved_values(segment, glossary["protectedNames"])
        if not preserved_value_occurs(value, segment["text"], translation)
    ]
    if missing:
        raise ValueError(
            f"{segment['id']}: missing protected values: {', '.join(missing)}"
        )
    failures = [
        {"source": term["source"], "expectedTarget": term["target"]}
        for term in glossary["terms"]
        if term.get("enforceExactTarget", False)
        and glossary_term_occurs(term["source"], segment["text"])
        and not any(
            glossary_term_occurs(target, translation)
            for target in [term["target"], *term.get("acceptedTargets", [])]
        )
    ]
    if failures:
        details = ", ".join(
            f"{failure['source']} -> {failure['expectedTarget']}"
            for failure in failures
        )
        raise ValueError(f"{segment['id']}: glossary validation failed: {details}")


def write_failure_artifact(path: Path, error: Exception, raw_output: str) -> None:
    failure = {
        "schemaVersion": 1,
        "capturedAt": datetime.now(timezone.utc).isoformat(),
        "errorType": type(error).__name__,
        "error": str(error),
        "lastRawOutput": raw_output[-1_000_000:],
    }
    atomic_write_json(path, failure)
    os.chmod(path, 0o600)


def translate_request(
    request: dict[str, Any],
    glossary: dict[str, Any],
    invoke: Callable[[str], str],
    *,
    model_revision: str,
    runtime_version: str,
    configuration_version: str,
    max_batch_characters: int,
    max_model_calls: int = 0,
    progress_path: Path | None = None,
) -> dict[str, Any]:
    normalized = validate_translation_request(request)
    if not isinstance(glossary.get("version"), int) or glossary["version"] < 1:
        raise ValueError("glossary version must be a positive integer")
    if not isinstance(glossary.get("terms"), list):
        raise ValueError("glossary terms must be an array")
    if not isinstance(glossary.get("protectedNames"), list):
        raise ValueError("glossary protectedNames must be an array")

    batches = create_batches(normalized["segments"], max_batch_characters)
    # Every correction prompt and every half of a split batch is another full
    # generation. Bounding them turns a runaway job into a fast, explicit
    # failure instead of a silent spiral that ends at the runtime ceiling.
    budget = max_model_calls if max_model_calls > 0 else 3 * len(batches) + 6
    spent = 0

    def invoke_bounded(prompt: str) -> str:
        nonlocal spent
        if spent >= budget:
            raise ValueError(
                f"translation stopped after its budget of {budget} model calls; "
                "the segment or the glossary needs owner review, not another retry"
            )
        spent += 1
        return invoke(prompt)

    def translate_batch(batch: list[dict[str, Any]]) -> list[dict[str, str]]:
        expected_ids = [segment["id"] for segment in batch]
        raw_output = invoke_bounded(build_prompt(batch, glossary))
        try:
            values = extract_translations(raw_output, expected_ids)
        except ValueError:
            if len(batch) < 2:
                raise
            left, right = split_batch(batch)
            return translate_batch(left) + translate_batch(right)

        batch_translations: list[dict[str, str]] = []
        for segment in batch:
            translation = values[segment["id"]]
            try:
                validate_segment_translation(segment, translation, glossary)
            except ValueError as error:
                correction_output = invoke_bounded(
                    build_correction_prompt(
                        segment,
                        glossary,
                        translation,
                        str(error),
                    )
                )
                translation = extract_translations(
                    correction_output, [segment["id"]]
                )[segment["id"]]
                validate_segment_translation(segment, translation, glossary)
            batch_translations.append(
                {"id": segment["id"], "translation": translation}
            )
        return batch_translations

    translated: list[dict[str, str]] = []
    write_progress(progress_path, stage="translating", total_batches=len(batches), completed_batches=0)
    for batch_number, batch in enumerate(batches, start=1):
        batch_characters = sum(len(segment["text"]) for segment in batch)
        print(
            f"Translation batch {batch_number}/{len(batches)}: "
            f"{len(batch)} segments, {batch_characters} characters",
            flush=True,
        )
        translated.extend(translate_batch(batch))
        write_progress(progress_path, stage="translating", total_batches=len(batches), completed_batches=batch_number)
    write_progress(progress_path, stage="assembling", total_batches=len(batches), completed_batches=len(batches))

    result = {
        "schemaVersion": 1,
        "articleId": normalized["articleId"],
        "sourceRevision": source_revision(normalized),
        "engine": ENGINE,
        "model": MODEL,
        "modelRevision": model_revision,
        "runtimeVersion": runtime_version,
        "configurationVersion": configuration_version,
        "glossaryVersion": glossary["version"],
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "segments": translated,
    }
    return validate_translation_result(result, normalized)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", required=True, type=Path)
    parser.add_argument("--glossary", required=True, type=Path)
    parser.add_argument("--llama-cli", required=True, type=Path)
    # Defaults to llama-server beside llama-cli, so the systemd unit needs no
    # change to pick up the job-scoped runtime.
    parser.add_argument("--llama-server", type=Path, default=None)
    parser.add_argument("--server-log", type=Path, default=None)
    parser.add_argument("--max-model-calls", type=int, default=0)
    parser.add_argument("--model-file", required=True, type=Path)
    parser.add_argument("--model-revision", required=True)
    parser.add_argument("--runtime-version", required=True)
    parser.add_argument("--configuration-version", default="10")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--failure-output", type=Path)
    parser.add_argument("--threads", type=int, default=12)
    # Measured on papabear 2026-12-17 over three runs each, 12 threads:
    # without --numa 5.41 / 5.76 / 5.84 tok/s, with distribute 6.33 / 6.47 /
    # 6.22. The ranges do not overlap. Two NUMA sockets and 5G of weights read
    # per token make placement worth more than the thread count.
    parser.add_argument("--numa", choices=["distribute", "isolate"], default=None)
    parser.add_argument("--context", type=int, default=16_384)
    parser.add_argument("--output-tokens", type=int, default=6_144)
    parser.add_argument("--max-batch-characters", type=int, default=20_000)
    parser.add_argument("--progress", type=Path, default=None)
    return parser.parse_args()


def main() -> None:
    os.umask(0o077)
    args = parse_args()
    if args.output.exists():
        raise ValueError("output file already exists")
    if not args.model_file.is_file():
        raise ValueError("model file does not exist")
    # Resolved before the model is touched: a missing binary costs seconds, not
    # the whole runtime ceiling.
    server_binary = resolve_server(args.llama_cli, args.llama_server)

    request = read_json(args.request)
    glossary = read_json(args.glossary)

    raw_outputs: list[str] = []

    try:
        with QwenServer(
            server_binary,
            args.model_file,
            threads=args.threads,
            context=args.context,
            log_path=args.server_log,
            extra_args=("--numa", args.numa) if args.numa else (),
        ) as server:
            print(f"Model loaded once for this job from {args.model_file}", flush=True)

            def invoke(prompt: str) -> str:
                output = server.complete(prompt, args.output_tokens)
                raw_outputs.append(output)
                return output

            result = translate_request(
                request,
                glossary,
                invoke,
                model_revision=args.model_revision,
                runtime_version=args.runtime_version,
                configuration_version=args.configuration_version,
                max_batch_characters=args.max_batch_characters,
                max_model_calls=args.max_model_calls,
                progress_path=args.progress,
            )
            print(f"Model calls used: {server.calls}", flush=True)
    except Exception as error:
        if args.failure_output is not None and raw_outputs:
            write_failure_artifact(args.failure_output, error, raw_outputs[-1])
        raise
    atomic_write_json(args.output, result)
    os.chmod(args.output, 0o600)
    print(f"Article: {result['articleId']}")
    print(f"Source revision: {result['sourceRevision']}")
    print(f"Segments: {len(result['segments'])}")
    print(f"Result: {args.output}")


if __name__ == "__main__":
    main()
