import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  completeDatabaseTranslation, correctDatabaseTranslation, failDatabaseTranslation,
  listActiveDatabaseTranslations, listRecoverableDatabaseTranslations, queueDatabaseTranslation,
  readDatabaseTranslationState, recoverDatabaseTranslation,
  startDatabaseTranslation,
} from "./database-translations.mjs";
import { writeTranslationArtifact } from "./translation-artifacts.mjs";
import { markdownToNarrationScript, normalizeNarrationScript, plainNarrationText } from "./narration-scripts.mjs";
import {
  queueTranslation, readTranslationState, reconcileTranslations, renderEnglish,
  translationRequestForDraft, translationSourceRevision, updateTranslationResult, writeTranslationRequest,
  readTranslationProgress,
} from "./translation-jobs.mjs";
import { RUNNING_TRANSLATION_TIMEOUT_MS } from "./translation-timeouts.mjs";

const TIMEOUT_MS = RUNNING_TRANSLATION_TIMEOUT_MS;

export function filesystemTranslationStore({ queueRoot, statesRoot, jobsRoot }) {
  return {
    queue: ({ draft, workflow }) => queueTranslation({ draft, queueRoot, statesRoot, workflow }),
    read: (articleId) => readTranslationState(statesRoot, articleId),
    update: (articleId, _revision, result, draft) => updateTranslationResult(statesRoot, articleId, draft, result),
    reconcile: ({ onComplete, onFailure }) => reconcileTranslations({ statesRoot, jobsRoot, onComplete, onFailure }),
  };
}

async function optionalJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function artifactValue(state, result, provenance, now, owner = {}) {
  return {
    schemaVersion: 1, articleId: state.articleId, sourceRevision: state.sourceRevision,
    result, provenance, ownerRevision: owner.ownerRevision ?? 0,
    ownerReviewedAt: owner.ownerReviewedAt ?? null, acceptedAt: now.toISOString(),
  };
}

export function databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot }) {
  return {
    async queue({ draft, workflow = "manual" }) {
      const jobId = `translation-${draft.articleId.replaceAll("-", "")}-r${draft.revision}-${randomUUID().slice(0, 8)}`;
      const { request, bodyLayout } = translationRequestForDraft(draft);
      const state = queueDatabaseTranslation(database, { draft, jobId, workflow, bodyLayout });
      if (state.jobId !== jobId) return state;
      try { await writeTranslationRequest({ request, jobId, queueRoot }); }
      catch (error) { failDatabaseTranslation(database, jobId, "translation request could not be queued"); throw error; }
      return state;
    },
    async read(articleId) {
      const state = readDatabaseTranslationState(database, articleId);
      // Worker progress lives beside the job on disk; SQLite records only
      // admission, lease and terminal states. Attach it while the job runs so
      // the editor can show batch 3 of 4 instead of twenty silent minutes.
      if (["queued", "running"].includes(state.status) && state.jobId) {
        const progress = await readTranslationProgress(jobsRoot, state.jobId);
        if (progress) state.progress = progress;
      }
      return state;
    },
    async update(articleId, revision, result, draft) {
      if (draft.articleId !== articleId || draft.revision !== revision) throw new Error("English translation is stale for this draft");
      const previous = readDatabaseTranslationState(database, articleId);
      const now = new Date();
      const ownerRevision = (previous.ownerRevision ?? 0) + 1;
      const { bodyLayout } = translationRequestForDraft(draft);
      const rebound = { ...previous, draftRevision: draft.revision, sourceRevision: translationSourceRevision(draft), bodyLayout };
      const corrected = {
        ...result,
        // A narration must never outlive the body it narrates. When the owner
        // sends no script, derive one from the English body they did send, the
        // same way renderEnglish does for an automatic translation. Reusing the
        // previous script here published audio that read the old article
        // (2026-12-16).
        narrationScript: normalizeNarrationScript(
          result?.narrationScript?.trim()
            ? result.narrationScript
            : markdownToNarrationScript(result?.body ?? "", plainNarrationText),
          "English narration script",
        ),
      };
      const value = artifactValue(rebound, corrected, previous.provenance, now, { ownerRevision, ownerReviewedAt: now.toISOString() });
      const artifact = await writeTranslationArtifact(artifactsRoot, value);
      return correctDatabaseTranslation(database, { draft, result: corrected, artifactPath: artifact.path, checksumSha256: artifact.checksumSha256, now });
    },
    async acceptResult(state, result, now) {
      if (result.sourceRevision !== state.sourceRevision) throw new Error("translation result source revision is invalid");
      const rendered = renderEnglish(result, state);
      const value = artifactValue(state, rendered, {
        engine: result.engine, model: result.model, modelRevision: result.modelRevision,
        runtimeVersion: result.runtimeVersion, configurationVersion: result.configurationVersion,
        glossaryVersion: result.glossaryVersion, generatedAt: result.generatedAt,
      }, now);
      const artifact = await writeTranslationArtifact(artifactsRoot, value);
      return completeDatabaseTranslation(database, { jobId: state.jobId, result: rendered,
        provenance: value.provenance, artifactPath: artifact.path, checksumSha256: artifact.checksumSha256, now });
    },
    async reconcile({ onComplete, onFailure, now = new Date() }) {
      for (const state of listActiveDatabaseTranslations(database)) {
        const root = join(jobsRoot, state.jobId);
        const result = await optionalJson(join(root, "result.json"));
        if (result) {
          if (state.status === "queued") startDatabaseTranslation(database, state.jobId, "systemd", new Date(now.getTime() + TIMEOUT_MS), now);
          const completed = await this.acceptResult(state, result, now);
          await onComplete?.(completed);
          continue;
        }
        const failure = await optionalJson(join(root, "failed-output.json"));
        if (failure) { const failed = failDatabaseTranslation(database, state.jobId, failure.error || "La traducción no pasó la validación.", now); await onFailure?.(failed); continue; }
        if (state.status === "queued" && await optionalJson(join(root, "request.json"))) {
          startDatabaseTranslation(database, state.jobId, "systemd", new Date(now.getTime() + TIMEOUT_MS), now);
        }
        if (state.status === "running" && state.startedAt && now.getTime() - new Date(state.startedAt).getTime() > TIMEOUT_MS) {
          const failed = failDatabaseTranslation(database, state.jobId, "La traducción excedió su límite automático y fue detenida.", now);
          await onFailure?.(failed);
        }
      }
      // A worker that outlived the publisher's deadline can still have written a
      // valid result. Accept it instead of asking the owner to pay for the whole
      // generation again. The model is never run again: only the result already
      // on disk is read, and only for the article's current revision, with its
      // source revision checked exactly as a timely result is.
      for (const state of listRecoverableDatabaseTranslations(database)) {
        const result = await optionalJson(join(jobsRoot, state.jobId, "result.json"));
        if (!result || result.sourceRevision !== state.sourceRevision) continue;
        const recovered = recoverDatabaseTranslation(database, state.jobId, now);
        const completed = await this.acceptResult(recovered, result, now);
        await onComplete?.(completed);
      }
    },
  };
}
