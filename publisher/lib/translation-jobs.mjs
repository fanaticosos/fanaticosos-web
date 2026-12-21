import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { markdownToNarrationScript, normalizeNarrationScript, plainNarrationText, stripEditorialMasthead } from "./narration-scripts.mjs";
import { normalizeArticleMarkdown } from "./article-markdown.mjs";
import { RUNNING_TRANSLATION_TIMEOUT_MS } from "./translation-timeouts.mjs";

const JOB_ID = /^translation-[0-9a-f]{32}-r[1-9][0-9]*-[0-9a-f]{8}$/;
// The systemd worker has a 120-minute hard stop. Allow reconciliation two
// additional minutes so systemd can record the authoritative result first.
// Shared with every store so the publisher and the worker cannot disagree.
const JOB_TIMEOUT_MS = RUNNING_TRANSLATION_TIMEOUT_MS;
let translationQueueBusy = false;

async function atomicJson(path, value) {
  const temporary = `${path}.${randomUUID()}.saving`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8", mode: 0o600, flag: "wx",
  });
  await rename(temporary, path);
}

function bodySegments(body) {
  body = stripEditorialMasthead(body);
  const parts = body.split(/(\n\s*\n)/);
  const segments = [];
  const layout = [];
  let sequence = 0;
  for (const part of parts) {
    if (/^\n\s*\n$/.test(part)) {
      layout.push({ separator: part });
      continue;
    }
    if (!part.trim()) continue;
    sequence += 1;
    const id = `body-${String(sequence).padStart(3, "0")}`;
    const marker = /^(#{1,6}\s+|>\s*|(?:[-*+]\s+)|(?:\d+[.)]\s+))/.exec(part);
    const prefix = marker?.[0] ?? "";
    const text = part.slice(prefix.length).trim();
    segments.push({ id, kind: prefix.startsWith("#") ? "heading" : prefix.startsWith(">") ? "quote" : /^(?:[-*+]|\d)/.test(prefix) ? "list-item" : "paragraph", text });
    layout.push({ id, prefix });
  }
  return { segments, layout };
}

export function translationRequestForDraft(draft) {
  const body = bodySegments(draft.body);
  if (body.segments.length + 2 > 512) throw new Error("the article has too many translation segments");
  if (body.segments.some((segment) => segment.text.length > 12_000)) throw new Error("an article paragraph is too long for translation");
  return {
    request: {
      schemaVersion: 1,
      articleId: draft.articleId,
      sourceLocale: "es",
      targetLocale: "en",
      segments: [
        { id: "title", kind: "title", text: draft.title },
        { id: "description", kind: "description", text: draft.description },
        ...body.segments,
      ],
    },
    bodyLayout: body.layout,
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function translationSourceRevision(draft) {
  const request = translationRequestForDraft(draft).request;
  const normalized = {
    ...request,
    segments: request.segments.map((segment) => ({ ...segment, preserve: segment.preserve ?? [] })),
  };
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

export function translationAcceptedForDraft(translation, draft) {
  if (translation?.status !== "completed") return false;
  if (translation.draftRevision === draft.revision || translation.sourceRevision === translationSourceRevision(draft)) return true;
  return Number.isInteger(translation.ownerRevision) && translation.ownerRevision > 0
    && Number.isFinite(Date.parse(translation.ownerReviewedAt ?? ""))
    && translation.artifact?.status === "accepted";
}

export async function writeTranslationRequest({ request, jobId, queueRoot }) {
  if (!JOB_ID.test(jobId)) throw new Error("translation job identity is invalid");
  await mkdir(queueRoot, { recursive: true, mode: 0o700 });
  const temporary = join(queueRoot, `.${jobId}.${randomUUID()}.queuing`);
  const target = join(queueRoot, jobId);
  await mkdir(temporary, { mode: 0o700 });
  await atomicJson(join(temporary, "request.json"), request);
  await rename(temporary, target);
  await writeFile(join(queueRoot, ".wake"), "\n", { mode: 0o600 });
}

export async function queueTranslation({ draft, queueRoot, statesRoot, workflow = "manual", now = new Date() }) {
  if (translationQueueBusy) throw new Error("translation is already running");
  translationQueueBusy = true;
  try {
  if (!["manual", "preview"].includes(workflow)) throw new Error("translation workflow is invalid");
  const jobId = `translation-${draft.articleId.replaceAll("-", "")}-r${draft.revision}-${randomUUID().slice(0, 8)}`;
  if (!JOB_ID.test(jobId)) throw new Error("translation job identity is invalid");
  await mkdir(queueRoot, { recursive: true, mode: 0o700 });
  await mkdir(statesRoot, { recursive: true, mode: 0o700 });
  const statePath = join(statesRoot, `${draft.articleId}.json`);
  try {
    const existing = JSON.parse(await readFile(statePath, "utf8"));
    if (["queued", "running"].includes(existing.status)) throw new Error("translation is already running");
  } catch (error) {
    if (error.code !== "ENOENT" && !/already/.test(error.message)) throw error;
    if (/already/.test(error.message)) throw error;
  }
  const { request, bodyLayout } = translationRequestForDraft(draft);
  await writeTranslationRequest({ request, jobId, queueRoot });
  const state = {
    schemaVersion: 1, articleId: draft.articleId, draftRevision: draft.revision,
    jobId, status: "queued", workflow, createdAt: now.toISOString(), updatedAt: now.toISOString(),
    bodyLayout,
  };
  await atomicJson(statePath, state);
  return state;
  } finally {
    translationQueueBusy = false;
  }
}

const PROGRESS_STAGES = ["translating", "assembling"];

// How far a running translation has got, as the worker left it beside the job.
//
// Counts only, and every field checked: the file sits in a job directory and
// nothing in it is trusted enough to reach the editor unexamined. A missing or
// malformed file is simply no progress, never an error — the state has to keep
// working when the worker is older than the publisher, or newer.
export function sanitizeTranslationProgress(progress) {
  if (
    progress?.schemaVersion !== 1
    || !PROGRESS_STAGES.includes(progress.stage)
    || !Number.isInteger(progress.totalBatches)
    || !Number.isInteger(progress.completedBatches)
    || progress.totalBatches <= 0
    || progress.completedBatches < 0
    || progress.completedBatches > progress.totalBatches
  ) return null;
  return {
    schemaVersion: 1,
    stage: progress.stage,
    totalBatches: progress.totalBatches,
    completedBatches: progress.completedBatches,
    ...(typeof progress.updatedAt === "string" ? { updatedAt: progress.updatedAt } : {}),
  };
}

export async function readTranslationProgress(jobsRoot, jobId) {
  try {
    return sanitizeTranslationProgress(JSON.parse(await readFile(join(jobsRoot, jobId, "progress.json"), "utf8")));
  } catch (error) {
    if (error.code !== "ENOENT" && error.name !== "SyntaxError") throw error;
    return null;
  }
}

export async function readTranslationState(statesRoot, articleId) {
  return JSON.parse(await readFile(join(statesRoot, `${articleId}.json`), "utf8"));
}

function correctedText(value, field, maximum) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  const selected = value.trim();
  if (selected.length > maximum) throw new Error(`${field} is too long`);
  return selected;
}

export async function updateTranslationResult(statesRoot, articleId, draft, result, now = new Date()) {
  const path = join(statesRoot, `${articleId}.json`);
  const state = JSON.parse(await readFile(path, "utf8"));
  if (state.articleId !== articleId || state.status !== "completed") throw new Error("accepted English translation is required");
  if (draft.articleId !== articleId) throw new Error("English translation draft identity is invalid");
  state.result = {
    title: correctedText(result?.title, "English title", 300),
    description: correctedText(result?.description, "English description", 500),
    body: correctedText(result?.body, "English body", 100_000),
    narrationScript: normalizeNarrationScript(
      typeof result?.narrationScript === "string" ? result.narrationScript : state.result?.narrationScript ?? "",
      "English narration script",
    ),
  };
  state.draftRevision = draft.revision;
  state.sourceRevision = translationSourceRevision(draft);
  state.bodyLayout = translationRequestForDraft(draft).bodyLayout;
  state.ownerRevision = (state.ownerRevision ?? 0) + 1;
  state.ownerReviewedAt = now.toISOString();
  state.updatedAt = now.toISOString();
  await atomicJson(path, state);
  return state;
}

export function renderEnglish(result, state) {
  const values = new Map(result.segments.map((segment) => [segment.id, segment.translation]));
  if (!values.has("title") || !values.has("description")) throw new Error("translation result is incomplete");
  const body = normalizeArticleMarkdown(state.bodyLayout.map((entry) => entry.separator ?? `${entry.prefix}${values.get(entry.id) ?? ""}`).join(""));
  return { title: values.get("title"), description: values.get("description"), body, narrationScript: markdownToNarrationScript(body, plainNarrationText) };
}

export async function reconcileTranslations({ statesRoot, jobsRoot, onComplete, onFailure, now = new Date() }) {
  await mkdir(statesRoot, { recursive: true, mode: 0o700 });
  const names = (await readdir(statesRoot)).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name));
  for (const name of names) {
    const path = join(statesRoot, name);
    const state = JSON.parse(await readFile(path, "utf8"));
    if (!["queued", "running"].includes(state.status)) continue;
    const job = join(jobsRoot, state.jobId);
    try {
      const result = JSON.parse(await readFile(join(job, "result.json"), "utf8"));
      state.status = "completed";
      state.result = renderEnglish(result, state);
      state.sourceRevision = result.sourceRevision;
      state.provenance = {
        engine: result.engine,
        model: result.model,
        modelRevision: result.modelRevision,
        runtimeVersion: result.runtimeVersion,
        configurationVersion: result.configurationVersion,
        glossaryVersion: result.glossaryVersion,
        generatedAt: result.generatedAt,
      };
      state.updatedAt = now.toISOString();
      await atomicJson(path, state);
      await onComplete?.(state);
      continue;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      const failure = JSON.parse(await readFile(join(job, "failed-output.json"), "utf8"));
      state.status = "failed";
      state.error = failure.error || "La traducción no pasó la validación.";
      state.updatedAt = now.toISOString();
      await atomicJson(path, state);
      await onFailure?.(state);
      continue;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (state.status === "queued") {
      try {
        await readFile(join(job, "request.json"));
        state.status = "running";
        state.updatedAt = now.toISOString();
        await atomicJson(path, state);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (now.getTime() - new Date(state.createdAt).getTime() > JOB_TIMEOUT_MS) {
      state.status = "failed";
      state.error = "La traducción excedió su límite automático y fue detenida.";
      state.updatedAt = now.toISOString();
      await atomicJson(path, state);
      await onFailure?.(state);
    }
  }
}
