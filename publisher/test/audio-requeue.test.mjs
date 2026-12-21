import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { databaseAudioStore } from "../lib/audio-store.mjs";
import { createDatabaseDraft } from "../lib/database-drafts.mjs";
import { closeDatabase, openDatabase } from "../lib/database.mjs";

const FIELDS = { title: "Título", description: "Resumen", body: "Artículo", category: "Bears", season: 2026, tags: [], status: "draft", featuredImage: {} };
const TRANSLATION = { status: "completed", draftRevision: 1, sourceRevision: "a".repeat(64), result: { title: "Title", description: "Summary", body: "Article" } };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "audio-requeue-test-"));
  const queueRoot = join(root, "queue"); const jobsRoot = join(root, "jobs"); const artifactsRoot = join(root, "artifacts");
  await mkdir(jobsRoot);
  const database = await openDatabase(join(root, "publisher.sqlite"));
  const draft = createDatabaseDraft(database, FIELDS);
  return { root, queueRoot, jobsRoot, database, draft, store: databaseAudioStore({ database, queueRoot, jobsRoot, artifactsRoot }) };
}

test("asking again for an audio whose queue entry was lost puts it back in the queue", async () => {
  const { queueRoot, database, draft, store } = await fixture();
  try {
    const first = await store.queueLocale({ draft, translation: TRANSLATION, locale: "en", policyRevision: "b".repeat(64) });
    const jobId = first.jobs.en.jobId;
    await access(join(queueRoot, jobId, "request.json"));

    // The dispatcher never saw it: two requests landed together and only one
    // woke it. On 2026-12-21 this stranded an English audio permanently.
    await rm(join(queueRoot, jobId), { recursive: true });
    await assert.rejects(access(join(queueRoot, jobId)), /ENOENT/);

    // Asking again must repair it. The database returns the job that already
    // exists, so a store that only writes when it recognises its own freshly
    // minted id writes nothing at all and the job stays invisible forever.
    const second = await store.queueLocale({ draft, translation: TRANSLATION, locale: "en", policyRevision: "b".repeat(64) });
    assert.equal(second.jobs.en.jobId, jobId, "the database keeps the admitted job");
    assert.equal(second.jobs.en.status, "queued");

    const request = JSON.parse(await readFile(join(queueRoot, jobId, "request.json"), "utf8"));
    assert.equal(request.locale ?? "en", "en");
  } finally { closeDatabase(database); }
});

test("re-queuing both locales repairs whichever entry is missing and leaves the other alone", async () => {
  const { queueRoot, database, draft, store } = await fixture();
  try {
    const first = await store.queue({ draft, translation: TRANSLATION, policyRevision: "b".repeat(64), workflow: "preview" });
    const spanish = first.jobs.es.jobId; const english = first.jobs.en.jobId;
    await rm(join(queueRoot, english), { recursive: true });

    const second = await store.queue({ draft, translation: TRANSLATION, policyRevision: "b".repeat(64), workflow: "preview" });
    assert.equal(second.jobs.es.jobId, spanish);
    assert.equal(second.jobs.en.jobId, english);
    await access(join(queueRoot, spanish, "request.json"));
    await access(join(queueRoot, english, "request.json"));
  } finally { closeDatabase(database); }
});

test("a retry rings the dispatcher even when the queue entry survived", async () => {
  const { queueRoot, database, draft, store } = await fixture();
  try {
    const first = await store.queueLocale({ draft, translation: TRANSLATION, locale: "en", policyRevision: "b".repeat(64) });
    const jobId = first.jobs.en.jobId;

    // The dispatcher consumed .wake and missed this job: the entry is intact,
    // nothing is coming for it. Keeping the entry is right; staying silent is
    // not, or the retry is a button that does nothing.
    await rm(join(queueRoot, ".wake"));

    await store.queueLocale({ draft, translation: TRANSLATION, locale: "en", policyRevision: "b".repeat(64) });
    await access(join(queueRoot, jobId, "request.json"));
    await access(join(queueRoot, ".wake"));
  } finally { closeDatabase(database); }
});
