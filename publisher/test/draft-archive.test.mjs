import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { draftStore } from "../lib/draft-store.mjs";

// Putting a draft out of sight without destroying it.
//
// Until now the publisher could not remove a draft at all: a test run, an
// abandoned idea or a duplicate stayed in the owner's list for good. Nothing
// is deleted here either, and on purpose. Every foreign key in this schema is
// ON DELETE RESTRICT: what was published keeps its history. So the list stops
// showing an archived article and everything it is made of stays where it was.

async function bench() {
  const root = await mkdtemp(join(tmpdir(), "fanaticosos-archive-"));
  const database = await openDatabase(join(root, "publisher.sqlite"));
  const drafts = draftStore(database);
  const make = (title) => drafts.create({
    title, description: "Resumen.", body: "Cuerpo.", category: "Chicago Bears",
    season: 2026, tags: [], status: "draft", featuredImage: {},
  });
  return { database, drafts, make };
}

test("an archived draft leaves the list and comes back whole", async (context) => {
  const { database, drafts, make } = await bench();
  context.after(() => closeDatabase(database));
  const keep = await make("Bears 28-34 Bills");
  const scratch = await make("Ensayo tecnico del publicador");

  assert.equal((await drafts.list()).length, 2);
  await drafts.archive(scratch.articleId);

  const listed = await drafts.list();
  assert.deepEqual(listed.map((draft) => draft.articleId), [keep.articleId], "only the one still in play is listed");
  assert.equal((await drafts.archived()).length, 1, "and the other is somewhere, not gone");

  // Nothing was destroyed: it still reads, with its revision intact.
  const stored = await drafts.read(scratch.articleId);
  assert.equal(stored.title, "Ensayo tecnico del publicador");
  assert.equal(stored.revision, scratch.revision);

  await drafts.restore(scratch.articleId);
  assert.equal((await drafts.list()).length, 2, "and it comes back when asked");
});

test("archiving something that is not there says so", async (context) => {
  const { database, drafts } = await bench();
  context.after(() => closeDatabase(database));
  await assert.rejects(drafts.archive("00000000-0000-4000-8000-000000000000"), /not found/);
});

test("an article the site is serving right now cannot be put out of sight", async (context) => {
  const { database, drafts, make } = await bench();
  context.after(() => closeDatabase(database));
  const live = await make("Bears 23-12 Jets");
  const revisionId = database.prepare("SELECT current_revision_id FROM articles WHERE id = ?").get(live.articleId).current_revision_id;
  const timestamp = "2026-12-23T18:00:00.000Z";
  const releaseJobId = `release-${live.articleId.replaceAll("-", "")}-r1-abcdef12`;
  database.prepare("INSERT INTO article_catalogs (id, created_at) VALUES ('catalog', ?)").run(timestamp);
  database.prepare("INSERT INTO article_catalog_entries (catalog_id, article_id, revision_id, position) VALUES ('catalog', ?, ?, 0)").run(live.articleId, revisionId);
  database.prepare("INSERT INTO site_settings_revisions (id, settings_json, created_at) VALUES ('settings', '{}', ?)").run(timestamp);
  database.prepare(`INSERT INTO releases (id, catalog_id, site_settings_revision_id, status, path, manifest_json,
    manifest_checksum_sha256, created_at, validated_at) VALUES (?, 'catalog', 'settings', 'validated', '/tmp/x', '{}', ?, ?, ?)`)
    .run(releaseJobId, "d".repeat(64), timestamp, timestamp);
  database.prepare(`INSERT INTO jobs (id, type, revision_id, idempotency_key, dependency_hash, status, checkpoint_json,
    available_at, created_at, finished_at) VALUES (?, 'release', ?, ?, ?, 'completed', '{}', ?, ?, ?)`)
    .run(releaseJobId, revisionId, `release:${releaseJobId}`, "d".repeat(64), timestamp, timestamp, timestamp);
  database.prepare(`INSERT INTO jobs (id, type, revision_id, idempotency_key, dependency_hash, status, checkpoint_json,
    available_at, created_at, finished_at) VALUES (?, 'deployment', ?, ?, ?, 'completed', '{}', ?, ?, ?)`)
    .run(`deploy-${releaseJobId}`, revisionId, `deploy:${releaseJobId}`, "e".repeat(64), timestamp, timestamp, timestamp);
  database.prepare(`INSERT INTO deployments (id, release_id, status, cloudflare_deployment_id, immutable_url, created_at, published_at)
    VALUES (?, ?, 'published', 'deployment-id', 'https://deployment-id.fanaticosos-web.pages.dev', ?, ?)`)
    .run(`deploy-${releaseJobId}`, releaseJobId, timestamp, timestamp);

  // Hiding it would take away the only way to edit what readers are reading.
  await assert.rejects(drafts.archive(live.articleId), /publicado en el sitio/);
  assert.equal((await drafts.list()).length, 1, "and it stays in the list");
});
