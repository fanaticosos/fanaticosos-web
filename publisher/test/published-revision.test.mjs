import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { completeDatabaseDeployment, failDatabaseDeployment, queueDatabaseDeployment, readDatabaseDeploymentState, readDatabasePublishedState, startDatabaseDeployment } from "../lib/database-deployments.mjs";
import { createDatabaseDraft, updateDatabaseDraft } from "../lib/database-drafts.mjs";
import { completeDatabaseRelease, queueDatabaseRelease, startDatabaseRelease } from "../lib/database-releases.mjs";
import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { databaseDeploymentStore } from "../lib/deployment-store.mjs";

const FIELDS = { title: "Título", description: "Resumen", body: "Artículo", category: "Bears", season: 2026, tags: [], status: "draft", featuredImage: {} };

function accepted(database, revisionId, id, type, locale, sha256) {
  const timestamp = "2026-09-09T00:00:00.000Z";
  database.prepare(`INSERT INTO artifacts (id, revision_id, type, locale, dependency_hash, status, path, checksum_sha256,
    created_at, updated_at, accepted_at) VALUES (?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?)`)
    .run(id, revisionId, type, locale, sha256, `/artifacts/${id}`, sha256, timestamp, timestamp, timestamp);
  return { id, sha256 };
}

function prepareDeployment(database, root, draft, revision, suffix, at) {
  const { articleId } = draft;
  const revisionId = database.prepare("SELECT id FROM revisions WHERE article_id = ? AND revision_number = ?").get(articleId, revision).id;
  const translation = { artifact: accepted(database, revisionId, `translation-r${revision}`, "translation", "en", "a".repeat(64)) };
  const audio = { jobs: {
    es: { result: { sha256: "b".repeat(64) }, artifact: accepted(database, revisionId, `audio-es-r${revision}`, "audio", "es", "b".repeat(64)) },
    en: { result: { sha256: "c".repeat(64) }, artifact: accepted(database, revisionId, `audio-en-r${revision}`, "audio", "en", "c".repeat(64)) },
  } };
  const releaseJobId = `release-${articleId.replaceAll("-", "")}-r${revision}-${suffix}`;
  const moment = Date.parse(at);
  queueDatabaseRelease(database, { draft: { ...draft, revision }, translation, audio, jobId: releaseJobId,
    path: join(root, `release-${revision}`), settings: { schemaVersion: 1 }, publishedAt: at,
    sourceCommit: "d".repeat(40), now: new Date(moment) });
  startDatabaseRelease(database, releaseJobId, new Date(moment + 600000), new Date(moment + 1000));
  completeDatabaseRelease(database, releaseJobId, { schemaVersion: 1, articleId }, "d".repeat(64), new Date(moment + 2000));
  const queued = queueDatabaseDeployment(database, { articleId, draftRevision: revision, releaseJobId, now: new Date(moment + 3000) });
  startDatabaseDeployment(database, queued.jobId, new Date(moment + 4000));
  return { releaseJobId, jobId: queued.jobId };
}

test("the published revision is the last deployment that reached the public site, not the last attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "published-revision-test-"));
  const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, FIELDS);
    const { articleId } = draft;

    // Revision 1 goes live.
    const first = prepareDeployment(database, root, draft, 1, "1234abcd", "2026-09-09T01:00:00Z");
    completeDatabaseDeployment(database, first.jobId, {
      schemaVersion: 1, environment: "production", jobId: first.releaseJobId,
      url: "https://first-deploy.fanaticosos-web.pages.dev", validatedAt: "2026-09-09T01:05:00Z",
    }, new Date("2026-09-09T01:06:00Z"));
    assert.equal(readDatabasePublishedState(database, articleId).draftRevision, 1);

    // The owner edits, prepares revision 2, and its deployment fails.
    updateDatabaseDraft(database, articleId, 1, { ...FIELDS, body: "Artículo corregido" }, new Date("2026-09-09T02:00:00Z"));
    const second = prepareDeployment(database, root, draft, 2, "5678efab", "2026-09-09T02:10:00Z");
    failDatabaseDeployment(database, second.jobId, "Cloudflare rechazó la subida.", new Date("2026-09-09T02:20:00Z"));

    // The newest attempt is the failed revision 2...
    const latest = readDatabaseDeploymentState(database, articleId);
    assert.equal(latest.draftRevision, 2);
    assert.equal(latest.status, "failed");

    // ...but readers are still served revision 1, and that is what the editor
    // must be told, so it never claims revision 2 is live.
    const published = readDatabasePublishedState(database, articleId);
    assert.equal(published.draftRevision, 1);
    assert.equal(published.status, "completed");
    assert.equal(published.receipt.url, "https://first-deploy.fanaticosos-web.pages.dev");

    const store = databaseDeploymentStore({ database, queueRoot: join(root, "queue"), releasesRoot: join(root, "releases") });
    assert.equal((await store.published(articleId)).draftRevision, 1);
  } finally { closeDatabase(database); }
});

test("an article that was never deployed reports no published revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "published-revision-none-"));
  const database = await openDatabase(join(root, "publisher.sqlite"));
  try {
    const draft = createDatabaseDraft(database, FIELDS);
    assert.equal(readDatabasePublishedState(database, draft.articleId), null);
    const store = databaseDeploymentStore({ database, queueRoot: join(root, "queue"), releasesRoot: join(root, "releases") });
    assert.equal(await store.published(draft.articleId), null);
  } finally { closeDatabase(database); }
});
