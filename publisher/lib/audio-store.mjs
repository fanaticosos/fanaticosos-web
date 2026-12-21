import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import {
  completeDatabaseAudio, databaseAudioFile, failDatabaseAudio, listActiveDatabaseAudio,
  queueDatabaseAudio, queueDatabaseAudioLocale, readDatabaseAudioState, startDatabaseAudio,
} from "./database-audio.mjs";
import { saveSpanishAudio, writeSpanishAudioJob } from "./spanish-audio-upload.mjs";
import { audioFileForState, queueTts, queueTtsLocale, readTtsState, readWorkerProgress, reconcileTts, ttsRequestForLocale, ttsRequestsForDraft } from "./tts-jobs.mjs";

const TIMEOUT_MS = 17 * 60 * 1000;

export function filesystemAudioStore({ queueRoot, statesRoot, jobsRoot }) {
  return {
    queue: (value) => queueTts({ ...value, queueRoot, statesRoot }),
    queueLocale: (value) => queueTtsLocale({ ...value, queueRoot, statesRoot }),
    read: (articleId) => readTtsState(statesRoot, articleId),
    file: (state, locale) => audioFileForState(state, locale, jobsRoot),
    reconcile: (callbacks) => reconcileTts({ statesRoot, jobsRoot, ...callbacks }),
    uploadSpanish: (value) => saveSpanishAudio({ ...value, jobsRoot, statesRoot }),
  };
}

async function optionalJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

async function writeRequest(queueRoot, jobId, request) {
  await mkdir(queueRoot, { recursive: true, mode: 0o700 });
  const temporary = join(queueRoot, `.${jobId}.${randomUUID()}.queuing`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    await writeFile(join(temporary, "request.json"), `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(queueRoot, jobId));
    await writeFile(join(queueRoot, ".wake"), "\n", { mode: 0o600 });
  } catch (error) { await rm(temporary, { recursive: true, force: true }); throw error; }
}

// A job admitted to the database but missing from the queue is invisible to
// the dispatcher and stays "queued" forever. Asking for it again does not
// help, because the database returns the job that already exists and the
// caller used to skip writing anything. Writing the request for whichever job
// the database actually returned is what makes a retry mean something.
//
// Re-queuing a job the dispatcher already moved is harmless: it skips any job
// whose directory is in the jobs root, so the stray entry is ignored.
async function ensureQueuedRequest(queueRoot, jobId, request) {
  try {
    await writeRequest(queueRoot, jobId, request);
  } catch (error) {
    // The entry survived but the dispatcher never saw it. Keeping the entry is
    // right; staying silent is not, so ring the bell again.
    if (error.code === "ENOTEMPTY" || error.code === "EEXIST") {
      await writeFile(join(queueRoot, ".wake"), "\n", { mode: 0o600 });
      return;
    }
    throw error;
  }
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function preserveArtifact(artifactsRoot, active, result, sourcePath) {
  if (basename(result.file ?? "") !== result.file || result.locale !== active.locale || result.sourceRevision !== active.sourceRevision) {
    throw new Error("audio result identity is invalid");
  }
  const metadata = await stat(sourcePath);
  if (!metadata.isFile() || metadata.size !== result.sizeBytes || await sha256(sourcePath) !== result.sha256) {
    throw new Error("audio result checksum is invalid");
  }
  const directory = join(artifactsRoot, active.articleId);
  const path = join(directory, `${active.locale}-${active.sourceRevision}-${result.sha256}.mp3`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    const existing = await stat(path);
    if (!existing.isFile() || existing.size !== result.sizeBytes || await sha256(path) !== result.sha256) throw new Error("audio artifact differs");
    return path;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  await copyFile(sourcePath, path, constants.COPYFILE_EXCL); await chmod(path, 0o600);
  return path;
}

export function databaseAudioStore({ database, queueRoot, jobsRoot, artifactsRoot }) {
  return {
    async queue({ draft, translation, policyRevision, workflow = "manual" }) {
      const requests = ttsRequestsForDraft(draft, translation); const article = draft.articleId.replaceAll("-", "");
      const jobIds = { es: `tts-es-${article}-r${draft.revision}-${randomUUID().slice(0, 8)}`, en: `tts-en-${article}-r${draft.revision}-${randomUUID().slice(0, 8)}` };
      const state = queueDatabaseAudio(database, { draft, requests, policyRevision, jobIds, workflow });
      for (const locale of ["es", "en"]) {
        const job = state.jobs[locale];
        if (job.status !== "queued") continue;
        try { await ensureQueuedRequest(queueRoot, job.jobId, requests[locale]); }
        catch (error) { failDatabaseAudio(database, job.jobId, "audio request could not be queued"); throw error; }
      }
      return readDatabaseAudioState(database, draft.articleId);
    },
    async queueLocale({ draft, translation, locale, policyRevision }) {
      const request = ttsRequestForLocale(draft, translation, locale);
      const jobId = `tts-${locale}-${draft.articleId.replaceAll("-", "")}-r${draft.revision}-${randomUUID().slice(0, 8)}`;
      const state = queueDatabaseAudioLocale(database, { draft, request, locale, policyRevision, jobId });
      const job = state.jobs[locale];
      if (job.status === "queued") {
        try { await ensureQueuedRequest(queueRoot, job.jobId, request); }
        catch (error) { failDatabaseAudio(database, job.jobId, "audio request could not be queued"); throw error; }
      }
      return readDatabaseAudioState(database, draft.articleId);
    },
    async uploadSpanish({ draft, translation, buffer, policyRevision, now = new Date(), probe }) {
      const written = await writeSpanishAudioJob({ draft, translation, buffer, jobsRoot, now, probe });
      queueDatabaseAudioLocale(database, { draft, request: written.request, locale: "es", policyRevision,
        jobId: written.jobId, workflow: "spanish-upload", uploaded: true, now });
      startDatabaseAudio(database, written.jobId, "owner-upload", new Date(now.getTime() + TIMEOUT_MS), now);
      const active = listActiveDatabaseAudio(database).find(({ jobId }) => jobId === written.jobId);
      const artifactPath = await preserveArtifact(artifactsRoot, active, { ...written.result, sourceRevision: written.request.sourceRevision }, written.path);
      completeDatabaseAudio(database, { jobId: written.jobId, result: written.result, artifactPath, checksumSha256: written.result.sha256, now });
      return readDatabaseAudioState(database, draft.articleId);
    },
    async read(articleId) {
      const state = readDatabaseAudioState(database, articleId);
      // Worker progress lives beside the job on disk; SQLite only records
      // admission, lease, and terminal states. Attach it for running jobs so
      // the editor can show block-by-block and quota progress.
      for (const locale of ["es", "en"]) {
        const job = state.jobs?.[locale];
        if (!job || !["running", "queued"].includes(job.status)) continue;
        const progress = await readWorkerProgress(jobsRoot, job.jobId);
        if (progress) job.progress = progress;
      }
      return state;
    },
    file(state, locale) { return databaseAudioFile(state, locale); },
    async reconcile({ onComplete, onFailure, now = new Date() }) {
      for (const active of listActiveDatabaseAudio(database)) {
        const root = join(jobsRoot, active.jobId); const result = await optionalJson(join(root, "audio", "result.json"));
        if (result) {
          if (active.status === "queued") startDatabaseAudio(database, active.jobId, "systemd", new Date(now.getTime() + TIMEOUT_MS), now);
          const sourcePath = join(root, "audio", basename(result.file));
          const artifactPath = await preserveArtifact(artifactsRoot, active, result, sourcePath);
          completeDatabaseAudio(database, { jobId: active.jobId, result, artifactPath, checksumSha256: result.sha256, now });
          const state = readDatabaseAudioState(database, active.articleId);
          if (state.status === "completed") await onComplete?.(state);
          continue;
        }
        const failure = await optionalJson(join(root, "failure.json"));
        if (failure) {
          failDatabaseAudio(database, active.jobId, failure.error || "La generación de audio no pudo completarse.", now);
          await onFailure?.(readDatabaseAudioState(database, active.articleId));
          continue;
        }
        if (active.status === "queued" && await optionalJson(join(root, "request.json"))) startDatabaseAudio(database, active.jobId, "systemd", new Date(now.getTime() + TIMEOUT_MS), now);
        if (active.status === "running" && active.startedAt && now.getTime() - new Date(active.startedAt).getTime() > TIMEOUT_MS) {
          failDatabaseAudio(database, active.jobId, "La generación de audio excedió su límite automático y fue detenida.", now);
          await onFailure?.(readDatabaseAudioState(database, active.articleId));
        }
      }
    },
  };
}
