import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { failDatabaseDeployment } from "../lib/database-deployments.mjs";
import { createDatabaseDraft } from "../lib/database-drafts.mjs";
import { deploymentStore } from "../lib/deployment-store.mjs";

// A deployment receipt from one attempt must never complete another.
//
// Every production deploy leaves a receipt beside the immutable release, and
// the receipt is keyed to the release, not to the attempt: both attempts on
// one release carry the same job id, so the id check in
// completeDatabaseDeployment cannot tell them apart. A failed attempt leaves
// its receipt on disk, and re-queuing clears the stale request but not the
// stale receipt. Nothing tested this, which is the gap the handoff recorded,
// and the behaviour was wrong: the retry reported the article published, with
// the previous attempt's URL, seconds after being queued and before anything
// was uploaded. When that first upload had been rolled back by a failed
// verification, the owner was told "published" while the site went on serving
// the old article.

async function validatedRelease() {
  const root = await mkdtemp(join(tmpdir(), "fanaticosos-receipt-"));
  const database = await openDatabase(join(root, "publisher.sqlite"));
  const queueRoot = join(root, "queue");
  const releasesRoot = join(root, "releases");
  const draft = createDatabaseDraft(database, {
    title: "Bears 28-34 Bills", description: "Resumen.", body: "Cuerpo.",
    category: "Chicago Bears", season: 2026, tags: [], status: "draft", featuredImage: {},
  });
  const revisionId = database.prepare("SELECT current_revision_id FROM articles WHERE id = ?").get(draft.articleId).current_revision_id;
  const releaseJobId = `release-${draft.articleId.replaceAll("-", "")}-r1-abcdef12`;
  const timestamp = "2026-09-09T01:00:00.000Z";
  database.prepare("INSERT INTO article_catalogs (id, created_at) VALUES ('catalog', ?)").run(timestamp);
  database.prepare("INSERT INTO article_catalog_entries (catalog_id, article_id, revision_id, position) VALUES ('catalog', ?, ?, 0)").run(draft.articleId, revisionId);
  database.prepare("INSERT INTO site_settings_revisions (id, settings_json, created_at) VALUES ('settings', '{}', ?)").run(timestamp);
  database.prepare(`INSERT INTO releases (id, catalog_id, site_settings_revision_id, status, path, manifest_json,
    manifest_checksum_sha256, created_at, validated_at) VALUES (?, 'catalog', 'settings', 'validated', ?, '{}', ?, ?, ?)`)
    .run(releaseJobId, join(releasesRoot, releaseJobId, "release"), "d".repeat(64), timestamp, timestamp);
  database.prepare(`INSERT INTO jobs (id, type, revision_id, idempotency_key, dependency_hash, status, checkpoint_json,
    available_at, created_at, finished_at) VALUES (?, 'release', ?, ?, ?, 'completed', '{}', ?, ?, ?)`)
    .run(releaseJobId, revisionId, `release:${releaseJobId}`, "d".repeat(64), timestamp, timestamp, timestamp);
  const store = deploymentStore({ database, queueRoot, releasesRoot });
  const releaseRoot = join(releasesRoot, releaseJobId);
  await mkdir(releaseRoot, { recursive: true });
  const receipt = (validatedAt, host) => ({
    schemaVersion: 1, environment: "production", jobId: releaseJobId,
    url: `https://${host}.fanaticosos-web.pages.dev`, validatedAt,
  });
  const writeReceipt = (value) => writeFile(join(releaseRoot, "cloudflare-production.json"), `${JSON.stringify(value)}\n`);
  const writeRequest = () => writeFile(join(releaseRoot, "production-request.json"), JSON.stringify({ releaseJobId }));
  return { database, store, draft, releaseJobId, receipt, writeReceipt, writeRequest };
}

test("a retry never inherits the receipt of the attempt that failed before it", async (context) => {
  const bench = await validatedRelease();
  context.after(() => closeDatabase(bench.database));
  const { store, draft, receipt, writeReceipt, writeRequest } = bench;

  // First attempt: queued, claimed, uploaded, receipt written — and then the
  // publisher gives up on it, the way a timeout or a failed verification
  // leaves it.
  const first = await store.queue({ articleId: draft.articleId, draftRevision: 1, releaseJobId: bench.releaseJobId, now: new Date("2026-09-09T01:01:00Z") });
  await writeRequest();
  await store.reconcile(draft.articleId, new Date("2026-09-09T01:02:00Z"));
  await writeReceipt(receipt("2026-09-09T01:03:00Z", "upload-that-was-rolled-back"));
  failDatabaseDeployment(bench.database, first.jobId, "plazo excedido", new Date("2026-09-09T02:00:00Z"));
  assert.equal((await store.read(draft.articleId)).status, "failed");

  // The owner retries. The stale receipt is still on disk, and both attempts
  // carry the same job id, so only its date tells them apart.
  const second = await store.queue({ articleId: draft.articleId, draftRevision: 1, releaseJobId: bench.releaseJobId, now: new Date("2026-09-09T03:00:00Z") });
  assert.equal(second.jobId, first.jobId, "both attempts share the release's job id, which is why the date is the guard");

  const after = await store.reconcile(draft.articleId, new Date("2026-09-09T03:00:30Z"));
  assert.notEqual(after.status, "completed", "a retry must not be published by the previous attempt's receipt");
  assert.notEqual(after.receipt?.url, receipt("", "upload-that-was-rolled-back").url, "and must never report that attempt's URL as live");
});

test("the receipt this attempt produced still completes it", async (context) => {
  const bench = await validatedRelease();
  context.after(() => closeDatabase(bench.database));
  const { store, draft, receipt, writeReceipt, writeRequest } = bench;

  // The guard must discriminate, not refuse everything: a receipt validated
  // while this attempt was running is the whole point of the mechanism.
  await store.queue({ articleId: draft.articleId, draftRevision: 1, releaseJobId: bench.releaseJobId, now: new Date("2026-09-09T01:01:00Z") });
  await writeRequest();
  assert.equal((await store.reconcile(draft.articleId, new Date("2026-09-09T01:02:00Z"))).status, "running");
  const fresh = receipt("2026-09-09T01:03:00Z", "deployment-id");
  await writeReceipt(fresh);

  const after = await store.reconcile(draft.articleId, new Date("2026-09-09T01:04:00Z"));
  assert.equal(after.status, "completed");
  assert.deepEqual((await store.read(draft.articleId)).receipt, fresh);
});
