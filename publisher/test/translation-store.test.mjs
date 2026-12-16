import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createDatabaseDraft } from "../lib/database-drafts.mjs";
import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { databaseTranslationStore } from "../lib/translation-store.mjs";

const owner = { title: "Título", description: "Descripción", body: "Artículo", category: "Bears", season: 2026, tags: [], status: "draft", featuredImage: {} };

test("SQLite translation store owns state while filesystem carries only worker payloads and artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "translation-store-test-"));
  const queueRoot = join(root, "queue");
  const jobsRoot = join(root, "jobs");
  const statesRoot = join(root, "states");
  const artifactsRoot = join(root, "artifacts");
  await mkdir(jobsRoot);
  const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, owner);
    const store = databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot });
    const queued = await store.queue({ draft, workflow: "preview" });
    assert.equal(queued.status, "queued");
    await assert.rejects(access(statesRoot), /ENOENT/);
    await rename(join(queueRoot, queued.jobId), join(jobsRoot, queued.jobId));
    const request = JSON.parse(await readFile(join(jobsRoot, queued.jobId, "request.json"), "utf8"));
    await writeFile(join(jobsRoot, queued.jobId, "result.json"), JSON.stringify({
      sourceRevision: queued.sourceRevision,
      segments: request.segments.map(({ id, text }) => ({ id, translation: `EN:${text}` })),
      engine: "qwen", model: "test", generatedAt: "2026-09-09T01:00:00.000Z",
    }));
    let completedCount = 0;
    await store.reconcile({ onComplete: () => { completedCount += 1; } });
    const completed = await store.read(draft.articleId);
    assert.equal(completed.status, "completed");
    assert.equal(completedCount, 1);
    assert.equal((await readFile(completed.artifact.path, "utf8")).includes("EN:Título"), true);
    await store.reconcile({ onComplete: () => { completedCount += 1; } });
    assert.equal(completedCount, 1);
    const corrected = await store.update(draft.articleId, draft.revision, {
      title: "Owner title", description: "Owner description", body: "Owner body",
    }, draft);
    assert.equal(corrected.ownerRevision, 1);
    assert.equal(corrected.result.title, "Owner title");
    await assert.rejects(access(statesRoot), /ENOENT/);
  } finally {
    closeDatabase(database);
  }
});

test("translation timeout starts at the lease rather than queue admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "translation-lease-timeout-test-"));
  const queueRoot = join(root, "queue"); const jobsRoot = join(root, "jobs"); const artifactsRoot = join(root, "artifacts");
  await mkdir(jobsRoot); const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, owner);
    const store = databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot });
    const queued = await store.queue({ draft });
    database.prepare("UPDATE jobs SET created_at = ?, available_at = ? WHERE id = ?")
      .run("2026-09-09T00:00:00.000Z", "2026-09-09T00:00:00.000Z", queued.jobId);
    await store.reconcile({ now: new Date("2026-09-09T02:00:00Z") });
    assert.equal((await store.read(draft.articleId)).status, "queued");
    await rename(join(queueRoot, queued.jobId), join(jobsRoot, queued.jobId));
    await store.reconcile({ now: new Date("2026-09-09T03:00:00Z") });
    const running = await store.read(draft.articleId);
    assert.equal(running.status, "running");
    assert.equal(running.startedAt, "2026-09-09T03:00:00.000Z");
    // The publisher's deadline sits beyond the unit's RuntimeMaxSec of 120min, so
    // it never declares a translation dead while systemd is still responsible.
    await store.reconcile({ now: new Date("2026-09-09T04:03:00Z") });
    assert.equal((await store.read(draft.articleId)).status, "running",
      "the publisher must not give up before the worker ceiling");
    await store.reconcile({ now: new Date("2026-09-09T05:03:00Z") });
    assert.equal((await store.read(draft.articleId)).status, "failed");
  } finally { closeDatabase(database); }
});

test("an owner correction never keeps the narration of the previous body", async () => {
  // 2026-12-16: the English article showed the new text while its audio read
  // the previous one, because a correction without a script reused the old one.
  const root = await mkdtemp(join(tmpdir(), "translation-narration-test-"));
  const queueRoot = join(root, "queue"); const jobsRoot = join(root, "jobs"); const artifactsRoot = join(root, "artifacts");
  await mkdir(jobsRoot); const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, owner);
    const store = databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot });
    const queued = await store.queue({ draft });
    await rename(join(queueRoot, queued.jobId), join(jobsRoot, queued.jobId));
    const request = JSON.parse(await readFile(join(jobsRoot, queued.jobId, "request.json"), "utf8"));
    await writeFile(join(jobsRoot, queued.jobId, "result.json"), JSON.stringify({
      sourceRevision: queued.sourceRevision,
      segments: request.segments.map(({ id, text }) => ({ id, translation: `OLD:${text}` })),
      engine: "qwen", model: "test", generatedAt: "2026-12-16T01:00:00.000Z",
    }));
    await store.reconcile({});
    const first = await store.read(draft.articleId);
    assert.equal(first.status, "completed");
    assert.match(first.result.narrationScript, /OLD:/, "the first narration comes from the first body");

    // The owner saves a corrected English body and sends no narration script.
    const corrected = await store.update(draft.articleId, draft.revision, {
      title: "New title", description: "New description", body: "The defense forced a fumble in the red zone.",
    }, draft);
    assert.doesNotMatch(corrected.result.narrationScript, /OLD:/,
      "a narration must never outlive the body it narrates");
    assert.match(corrected.result.narrationScript, /red zone/,
      "the narration must come from the body the owner just saved");
  } finally { closeDatabase(database); }
});

test("a valid late result completes a translation the publisher already failed", async () => {
  // 2026-12-15: a worker kept generating past the publisher's deadline, was
  // marked failed, and then wrote a valid result nothing would accept. The owner
  // must never pay for that generation twice, and Qwen is never run again here.
  const root = await mkdtemp(join(tmpdir(), "translation-late-result-test-"));
  const queueRoot = join(root, "queue"); const jobsRoot = join(root, "jobs"); const artifactsRoot = join(root, "artifacts");
  await mkdir(jobsRoot); const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, owner);
    const store = databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot });
    const queued = await store.queue({ draft });
    await rename(join(queueRoot, queued.jobId), join(jobsRoot, queued.jobId));
    await store.reconcile({ now: new Date("2026-09-09T00:00:00Z") });
    await store.reconcile({ now: new Date("2026-09-09T06:00:00Z") });
    assert.equal((await store.read(draft.articleId)).status, "failed");

    const request = JSON.parse(await readFile(join(jobsRoot, queued.jobId, "request.json"), "utf8"));
    const segments = request.segments.map(({ id, text }) => ({ id, translation: `EN:${text}` }));

    // A result for another revision is stale and must never be revived.
    await writeFile(join(jobsRoot, queued.jobId, "result.json"), JSON.stringify({
      sourceRevision: "0000000000000000000000000000000000000000000000000000000000000000",
      segments, engine: "qwen", model: "test", generatedAt: "2026-09-09T05:00:00.000Z",
    }));
    await store.reconcile({ now: new Date("2026-09-09T06:10:00Z") });
    assert.equal((await store.read(draft.articleId)).status, "failed",
      "a result for another revision must not be accepted");

    await writeFile(join(jobsRoot, queued.jobId, "result.json"), JSON.stringify({
      sourceRevision: queued.sourceRevision,
      segments, engine: "qwen", model: "test", generatedAt: "2026-09-09T05:00:00.000Z",
    }));
    let completedCount = 0;
    await store.reconcile({ onComplete: () => { completedCount += 1; }, now: new Date("2026-09-09T06:20:00Z") });
    const recovered = await store.read(draft.articleId);
    assert.equal(recovered.status, "completed");
    assert.equal(recovered.jobId, queued.jobId, "the same job is recovered, not a new one");
    assert.equal(completedCount, 1, "completion must fire exactly once");
    assert.equal((await readFile(recovered.artifact.path, "utf8")).includes("EN:Título"), true);

    await store.reconcile({ onComplete: () => { completedCount += 1; }, now: new Date("2026-09-09T06:30:00Z") });
    assert.equal(completedCount, 1, "a recovered translation must not be completed twice");
  } finally { closeDatabase(database); }
});
