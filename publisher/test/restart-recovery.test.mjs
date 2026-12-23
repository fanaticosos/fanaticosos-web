import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { startDatabaseTranslation } from "../lib/database-translations.mjs";
import { databaseDraftStore } from "../lib/draft-store.mjs";
import { databaseTranslationStore } from "../lib/translation-store.mjs";
import { RUNNING_TRANSLATION_TIMEOUT_MS } from "../lib/translation-timeouts.mjs";

// What happens to work in flight when the publisher goes away.
//
// Translation, TTS, build and upload all run outside the publisher, in their
// own bounded units, and all of them outlive a publisher restart. Each store
// had tests for its happy path and none for the restart, which is the gap
// handoff 14.6 recorded: a deploy, a service restart or an OOM kill in the
// middle of a job was only ever exercised in production. These walk the
// three ways the publisher can come back and find work it does not remember
// starting, with the real reconciliation code deciding each one.
//
// A restart is modelled the only way it can honestly be modelled: a NEW store
// instance over the same database and the same roots, which is exactly what
// the process gets when it comes back up. Nothing is reached into.

async function fixture() {
  const roots = {};
  for (const name of ["drafts", "queue", "states", "jobs", "database"]) {
    roots[name] = await mkdtemp(join(tmpdir(), `fanaticosos-restart-${name}-`));
  }
  const database = await openDatabase(join(roots.database, "publisher.sqlite"));
  const drafts = databaseDraftStore(database);
  // Each call builds the store the way the booting process builds it.
  const boot = () => databaseTranslationStore({
    database, queueRoot: roots.queue, jobsRoot: roots.jobs, artifactsRoot: roots.states,
  });
  return { database, drafts, boot, roots };
}

async function draftWithTranslationRunning({ drafts, boot, roots }) {
  const draft = await drafts.create({
    title: "Bears 28-34 Bills", description: "Resumen del partido.",
    body: "## Primer cuarto\n\nChicago tomo ventaja temprano.\n\nBuffalo respondio.",
    category: "Chicago Bears", season: 2026, tags: ["NFL"], status: "draft", featuredImage: {},
  });
  const store = boot();
  const queued = await store.queue({ draft });
  const state = await store.read(draft.articleId);
  // The segments the worker is asked to translate are the ones the publisher
  // wrote into the job; a result that invents its own would be rejected, as it
  // should be, so the test answers the real request.
  const segments = [
    { id: "title", translation: "Bears 28-34 Bills" },
    { id: "description", translation: "Game recap." },
    // One English line per body segment the publisher asked about, in order.
    ...state.bodyLayout.filter((entry) => entry.id).map((entry, index) => ({
      id: entry.id, translation: ["First quarter", "Chicago led early.", "Buffalo answered."][index] ?? "Text.",
    })),
  ];
  const result = {
    sourceRevision: state.sourceRevision, segments,
    engine: "llama.cpp", model: "qwen3-8b", modelRevision: "Q4_K_M", runtimeVersion: "b10195",
    configurationVersion: "1", glossaryVersion: "1", generatedAt: new Date().toISOString(),
  };
  return { draft, jobId: queued.jobId ?? state.jobId, result, roots };
}

const writeResult = async (roots, jobId, result) => {
  await mkdir(join(roots.jobs, jobId), { recursive: true });
  await writeFile(join(roots.jobs, jobId, "result.json"), JSON.stringify(result));
};

test("the publisher restarts mid-translation and adopts the finished work instead of losing it", async (context) => {
  const bench = await fixture();
  context.after(() => closeDatabase(bench.database));
  const { draft, jobId, result, roots } = await draftWithTranslationRunning(bench);

  // The dispatcher leased the job and the worker is running.
  startDatabaseTranslation(bench.database, jobId, "systemd", new Date(Date.now() + RUNNING_TRANSLATION_TIMEOUT_MS));
  assert.equal((await bench.boot().read(draft.articleId)).status, "running");

  // The publisher dies here. The worker does not: it finishes and writes its
  // result, with nobody listening.
  await writeResult(roots, jobId, result);

  // The publisher comes back and reconciles.
  const rebooted = bench.boot();
  const completed = [];
  await rebooted.reconcile({ onComplete: (state) => completed.push(state) });

  const after = await rebooted.read(draft.articleId);
  assert.equal(after.status, "completed", "a finished translation must survive the restart");
  assert.equal(after.result.title, "Bears 28-34 Bills");
  assert.match(after.result.body, /First quarter/);
  assert.equal(completed.length, 1, "the restart must announce the work it adopted");
});

test("a translation whose worker died is failed, never left running for ever", async (context) => {
  const bench = await fixture();
  context.after(() => closeDatabase(bench.database));
  const { draft, jobId } = await draftWithTranslationRunning(bench);

  startDatabaseTranslation(bench.database, jobId, "systemd", new Date(Date.now() + RUNNING_TRANSLATION_TIMEOUT_MS));

  // The worker was killed: no result, no failure file, nothing on disk. Left
  // alone this is the state the owner saw as a screen stuck on "Inglés".
  const failures = [];
  await bench.boot().reconcile({
    onFailure: (state) => failures.push(state),
    now: new Date(Date.now() + RUNNING_TRANSLATION_TIMEOUT_MS + 60_000),
  });

  const after = await bench.boot().read(draft.articleId);
  assert.equal(after.status, "failed", "a dead worker must end as a failure the owner can retry");
  assert.ok(after.error, "the failure must carry a reason");
  assert.equal(failures.length, 1);
});

test("a worker that outlived its deadline is still believed, and the model is never run twice", async (context) => {
  const bench = await fixture();
  context.after(() => closeDatabase(bench.database));
  const { draft, jobId, result, roots } = await draftWithTranslationRunning(bench);

  startDatabaseTranslation(bench.database, jobId, "systemd", new Date(Date.now() + RUNNING_TRANSLATION_TIMEOUT_MS));

  // First reconciliation: the deadline has passed with nothing on disk, so the
  // job is failed.
  const late = new Date(Date.now() + RUNNING_TRANSLATION_TIMEOUT_MS + 60_000);
  await bench.boot().reconcile({ now: late });
  assert.equal((await bench.boot().read(draft.articleId)).status, "failed");

  // Then the worker, which was never dead, finishes and writes a valid result
  // for the article's current revision. An hour and a half of GPU time is on
  // disk; reconciliation must take it rather than charge the owner again.
  await writeResult(roots, jobId, result);
  const rebooted = bench.boot();
  await rebooted.reconcile({ now: new Date(late.getTime() + 60_000) });

  const after = await rebooted.read(draft.articleId);
  assert.equal(after.status, "completed", "a late but valid result must be recovered, not regenerated");
  assert.match(after.result.body, /First quarter/);
});
