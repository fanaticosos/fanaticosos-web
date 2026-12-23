import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { startDatabaseDeployment } from "../lib/database-deployments.mjs";
import { createDatabaseDraft } from "../lib/database-drafts.mjs";
import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { deploymentStore } from "../lib/deployment-store.mjs";

const articleId = "00000000-0000-4000-8000-000000000001";
const releaseJobId = "release-00000000000040008000000000000001-r1-abcdef12";

function validatedRelease(database, { id = articleId, releaseId = releaseJobId, createdAt = "2026-08-24T11:00:00.000Z" } = {}) {
  const draft = createDatabaseDraft(database, {
    title: `Título ${id}`, description: "Resumen", body: "Artículo",
    category: "Bears", season: 2026, tags: [], status: "draft", featuredImage: {},
  }, new Date(createdAt));
  const revisionId = database.prepare("SELECT current_revision_id FROM articles WHERE id = ?").get(draft.articleId).current_revision_id;
  const suffix = draft.articleId.replaceAll("-", "").slice(0, 12);
  const catalogId = `catalog-${suffix}`;
  const settingsId = `settings-${suffix}`;
  database.prepare("INSERT INTO article_catalogs (id, created_at) VALUES (?, ?)").run(catalogId, createdAt);
  database.prepare("INSERT INTO article_catalog_entries (catalog_id, article_id, revision_id, position) VALUES (?, ?, ?, 0)")
    .run(catalogId, draft.articleId, revisionId);
  database.prepare("INSERT INTO site_settings_revisions (id, settings_json, created_at) VALUES (?, '{}', ?)").run(settingsId, createdAt);
  database.prepare(`INSERT INTO releases (id, catalog_id, site_settings_revision_id, status, path, manifest_json,
    manifest_checksum_sha256, created_at, validated_at) VALUES (?, ?, ?, 'validated', ?, '{}', ?, ?, ?)`)
    .run(releaseId, catalogId, settingsId, `/releases/${releaseId}`, "d".repeat(64), createdAt, createdAt);
  database.prepare(`INSERT INTO jobs (id, type, revision_id, idempotency_key, dependency_hash, status, checkpoint_json,
    available_at, created_at, finished_at) VALUES (?, 'release', ?, ?, ?, 'completed', '{}', ?, ?, ?)`)
    .run(releaseId, revisionId, `release:${releaseId}`, "d".repeat(64), createdAt, createdAt, createdAt);
  return draft;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "fanaticosos-deployment-"));
  const database = await openDatabase(join(root, "publisher.sqlite"));
  const queueRoot = join(root, "queue");
  const releasesRoot = join(root, "releases");
  return { root, database, queueRoot, releasesRoot, store: deploymentStore({ database, queueRoot, releasesRoot }) };
}

test("an active production deployment blocks an overlapping deployment", async () => {
  const value = await fixture();
  try {
    const first = validatedRelease(value.database);
    const nextArticleId = "11111111-1111-4111-8111-111111111111";
    const nextReleaseId = "release-11111111111141118111111111111111-r1-bcdef123";
    const next = validatedRelease(value.database, { id: nextArticleId, releaseId: nextReleaseId });
    await value.store.queue({ articleId: first.articleId, draftRevision: 1, releaseJobId, now: new Date("2026-08-24T12:00:00Z") });
    await assert.rejects(
      value.store.queue({ articleId: next.articleId, draftRevision: 1, releaseJobId: nextReleaseId, now: new Date("2026-08-24T12:01:00Z") }),
      /publicación en curso/,
    );
  } finally { closeDatabase(value.database); }
});

test("a stale production deployment is released before a new one is queued", async () => {
  const value = await fixture();
  try {
    const firstDraft = validatedRelease(value.database);
    const first = await value.store.queue({ articleId: firstDraft.articleId, draftRevision: 1, releaseJobId, now: new Date("2026-08-24T11:00:00Z") });
    startDatabaseDeployment(value.database, first.jobId, new Date("2026-08-24T11:00:00Z"));
    const nextArticleId = "11111111-1111-4111-8111-111111111111";
    const nextReleaseId = "release-11111111111141118111111111111111-r1-bcdef123";
    const next = validatedRelease(value.database, { id: nextArticleId, releaseId: nextReleaseId });
    const queued = await value.store.queue({ articleId: next.articleId, draftRevision: 1, releaseJobId: nextReleaseId, now: new Date("2026-08-24T12:00:00Z") });
    assert.equal(queued.status, "queued");
    const stale = await value.store.read(firstDraft.articleId);
    assert.equal(stale.status, "failed");
    assert.match(stale.error, /liberada automáticamente/);
  } finally { closeDatabase(value.database); }
});

test("reconciliation fails a deployment that exceeds its timeout", async () => {
  const value = await fixture();
  try {
    const draft = validatedRelease(value.database);
    const queued = await value.store.queue({ articleId: draft.articleId, draftRevision: 1, releaseJobId, now: new Date("2026-08-24T11:00:00Z") });
    await mkdir(join(value.releasesRoot, releaseJobId), { recursive: true });
    await writeFile(join(value.releasesRoot, releaseJobId, "production-request.json"), "{}\n");
    assert.equal((await value.store.reconcile(draft.articleId, new Date("2026-08-24T11:01:00Z"))).status, "running");
    const reconciled = await value.store.reconcile(draft.articleId, new Date("2026-08-24T12:00:00Z"));
    assert.equal(reconciled.status, "failed");
    assert.match(reconciled.error, /límite automático/);
    assert.equal(value.database.prepare("SELECT status FROM jobs WHERE id = ?").get(queued.jobId).status, "failed");
  } finally { closeDatabase(value.database); }
});

test("legacy root-only deployment failure records do not wedge the queue", async (context) => {
  if (process.getuid?.() === 0) context.skip("root can read mode-000 fixtures");
  const value = await fixture();
  try {
    const draft = validatedRelease(value.database);
    const queued = await value.store.queue({ articleId: draft.articleId, draftRevision: 1, releaseJobId, now: new Date("2026-08-24T11:00:00Z") });
    startDatabaseDeployment(value.database, queued.jobId, new Date("2026-08-24T11:01:00Z"));
    const releaseRoot = join(value.releasesRoot, releaseJobId);
    await mkdir(releaseRoot, { recursive: true });
    const failurePath = join(releaseRoot, "production-failure.json");
    await writeFile(failurePath, "{}", { mode: 0o600 });
    await chmod(failurePath, 0o000);
    context.after(() => chmod(failurePath, 0o600));
    const reconciled = await value.store.reconcile(draft.articleId, new Date("2026-08-24T11:02:00Z"));
    assert.equal(reconciled.status, "failed");
    assert.match(reconciled.error, /sitio anterior permanece activo/);
  } finally { closeDatabase(value.database); }
});
