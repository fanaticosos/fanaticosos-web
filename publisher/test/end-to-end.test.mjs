import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { closeDatabase, openDatabase } from "../lib/database.mjs";
import { completeDatabaseAudio, startDatabaseAudio } from "../lib/database-audio.mjs";
import { completeDatabaseDeployment, startDatabaseDeployment } from "../lib/database-deployments.mjs";
import { completeDatabaseRelease, startDatabaseRelease } from "../lib/database-releases.mjs";
import { completeDatabaseTranslation, startDatabaseTranslation } from "../lib/database-translations.mjs";
import { databaseAudioStore } from "../lib/audio-store.mjs";
import { deploymentStore } from "../lib/deployment-store.mjs";
import { databaseDraftStore } from "../lib/draft-store.mjs";
import { databaseMusicStore } from "../lib/music-store.mjs";
import { saveDatabaseMusicSettings } from "../lib/database-music.mjs";
import { databaseReleaseStore } from "../lib/release-store.mjs";
import { databaseTranslationStore } from "../lib/translation-store.mjs";
import { articleProseDigest } from "../lib/release.mjs";
import { createPublisherServer } from "../server.mjs";

// The whole road, once, in one test.
//
// Every stage had tests of its own and the road between them had none, so the
// only thing that ever walked draft -> translation -> both audios -> preview
// -> publish was the owner, by hand, on a Tuesday, finding each break in
// production. This is the gap handoff 14.1 recorded. The workers themselves
// are out of reach here (llama.cpp, a TTS provider, Cloudflare), so each one
// is completed the way its real exit hook completes it, and everything
// between — the gates, the freshness rules, the prose digest, the published
// truth — is the real code.

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function publisher() {
  const roots = {};
  for (const name of ["drafts", "uploads", "notifications", "queue", "states", "jobs", "releases", "database"]) {
    roots[name] = await mkdtemp(join(tmpdir(), `fanaticosos-e2e-${name}-`));
  }
  const database = await openDatabase(join(roots.database, "publisher.sqlite"));
  // The site's settings live in the database, where the music store reads them.
  // Without a revision there is nothing to read and the publisher answers 404,
  // which is what the filesystem store used to hide behind a file on disk.
  saveDatabaseMusicSettings(database, {
    version: 1,
    music: {
      playlistUrl: "https://music.fanaticosos.com/share/playlist",
      weeklySongUrl: "https://music.fanaticosos.com/share/s/s",
      weeklySong: {
        title: "Bear Down", artist: "Jerry Downs", album: "Chicago Football", duration: 134,
        coverUrl: "https://music.fanaticosos.com/share/img/c",
        streamUrl: "https://music.fanaticosos.com/share/s/s",
      },
    },
  });
  const siteSettingsPath = join(roots.drafts, "site-settings.json");
  const server = createPublisherServer({
    draftsRoot: roots.drafts, uploadsRoot: roots.uploads, notificationsRoot: roots.notifications,
    queueRoot: roots.queue, statesRoot: roots.states, jobsRoot: roots.jobs,
    releasesRoot: roots.releases, siteSettingsPath,
    musicStore: databaseMusicStore({
      database, queueRoot: roots.queue, releasesRoot: roots.releases,
      resolver: async () => ({
        title: "Bear Down", artist: "Jerry Downs", album: "Chicago Football", duration: 134,
        coverUrl: "https://music.fanaticosos.com/share/img/c",
        streamUrl: "https://music.fanaticosos.com/share/s/s",
      }),
    }),
    // Every store is the SQLite one, because that is what production runs:
    // a test on the filesystem halves would prove the road nobody walks.
    draftStore: databaseDraftStore(database),
    translationStore: databaseTranslationStore({ database, queueRoot: roots.queue, jobsRoot: roots.jobs, artifactsRoot: roots.states }),
    audioStore: databaseAudioStore({ database, queueRoot: roots.queue, jobsRoot: roots.jobs, artifactsRoot: roots.states }),
    releaseStore: databaseReleaseStore({
      database, queueRoot: roots.queue, releasesRoot: roots.releases, uploadsRoot: roots.uploads,
      imagesRoot: roots.uploads, repository: roots.drafts,
      resolveSourceCommit: async () => "a".repeat(40),
    }),
    deploymentStore: deploymentStore({ database, queueRoot: roots.queue, releasesRoot: roots.releases }),
  });
  server.once("close", () => closeDatabase(database));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const value = text ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(value?.error ?? `HTTP ${response.status}`);
    return value;
  };
  return { server, database, call, roots };
}

test("the whole road: draft, translation, both audios, preview, publish", async (context) => {
  const { server, database, call } = await publisher();
  context.after(() => server.close());

  // 1. The draft.
  const { draft } = await call("POST", "/api/drafts", {
    title: "Bears 28-34 Bills", description: "Resumen del partido.",
    body: "## Primer cuarto\n\nChicago tomo ventaja temprano.\n\nBuffalo respondio.",
    category: "Chicago Bears", season: 2026, tags: ["NFL"], status: "draft", featuredImage: {},
  });
  assert.equal(draft.revision, 1);

  // 2. The translation, completed the way its worker completes it.
  const queuedTranslation = await call("POST", `/api/drafts/${draft.articleId}/translation`, { expectedRevision: 1 });
  const english = {
    title: "Bears 28-34 Bills", description: "Game recap.",
    body: "## First quarter\n\nChicago led early.\n\nBuffalo answered.",
    narrationScript: "Chicago led early. Buffalo answered.",
  };
  const translationArtifact = JSON.stringify(english);
  // The dispatcher leases a job before its worker runs; completing one that
  // was never leased is refused, and so the test walks the same two steps.
  const lease = () => new Date(Date.now() + 10 * 60_000);
  startDatabaseTranslation(database, queuedTranslation.translation.jobId, "systemd", lease());
  completeDatabaseTranslation(database, {
    jobId: queuedTranslation.translation.jobId, result: english,
    provenance: { model: "qwen3-8b", runtime: "b10195" },
    artifactPath: "result.json", checksumSha256: sha256(translationArtifact),
  });
  const afterTranslation = await call("GET", `/api/drafts/${draft.articleId}/translation`);
  assert.equal(afterTranslation.translation.status, "completed");

  // 3. Publishing is refused before the audio exists. The gate is the point.
  await assert.rejects(
    () => call("POST", `/api/drafts/${draft.articleId}/publish`, { expectedRevision: 1 }),
    /.+/,
    "publishing without audio must be refused",
  );

  // 4. Both audios. Each is its own job, with its own staleness rules, and
  // the article cannot go out with only one of them.
  const audioSha = {};
  for (const locale of ["es", "en"]) {
    const queued = await call("POST", `/api/drafts/${draft.articleId}/audio/${locale}`, { expectedRevision: 1 });
    const jobId = queued.audio.jobs[locale].jobId;
    const bytes = `${locale} audio bytes`;
    audioSha[locale] = sha256(bytes);
    startDatabaseAudio(database, jobId, "systemd", lease());
    completeDatabaseAudio(database, {
      jobId,
      result: { sha256: audioSha[locale], bytes: bytes.length, durationSeconds: 61 },
      artifactPath: `${locale}.mp3`, checksumSha256: audioSha[locale],
    });
  }
  const withAudio = await call("GET", `/api/drafts/${draft.articleId}/audio`);
  assert.equal(withAudio.audio.status, "completed");

  // 5. The preview. Its manifest carries a digest of the prose it was built
  // from; that digest is what proves the text going live is the text the
  // owner saw, and matching revision numbers do not, because two previews of
  // one revision can hold different English.
  const buildPreview = async () => {
    const queued = await call("POST", `/api/drafts/${draft.articleId}/release`, { expectedRevision: 1 });
    const jobId = queued.release.jobId;
    const current = await call("GET", `/api/drafts/${draft.articleId}/translation`);
    const manifest = {
      schemaVersion: 1, commit: "a".repeat(40), deployment: "disabled",
      prose: articleProseDigest({ draft, translation: current.translation }),
      assets: {
        esAudio: { path: "public/audio/es.mp3", sha256: audioSha.es },
        enAudio: { path: "public/audio/en.mp3", sha256: audioSha.en },
      },
    };
    startDatabaseRelease(database, jobId, lease());
    completeDatabaseRelease(database, jobId, manifest, sha256(JSON.stringify(manifest)));
    return jobId;
  };
  await buildPreview();
  const preview = await call("GET", `/api/drafts/${draft.articleId}/release`);
  assert.equal(preview.release.status, "completed");
  assert.equal(preview.drift, null, "a preview just built from the current text has not drifted");

  // 6. Publish, and the site now serves this revision.
  const queuedDeployment = await call("POST", `/api/drafts/${draft.articleId}/publish`, { expectedRevision: 1 });
  const deploymentId = queuedDeployment.deployment.jobId;
  startDatabaseDeployment(database, deploymentId);
  completeDatabaseDeployment(database, deploymentId, {
    schemaVersion: 1, environment: "production", jobId: deploymentId.replace(/^deploy-/, ""),
    url: "https://abc123.fanaticosos-web.pages.dev", validatedAt: new Date().toISOString(),
  });
  const published = await call("GET", `/api/drafts/${draft.articleId}/publish`);
  assert.equal(published.published.draftRevision, 1);
  assert.equal(published.published.status, "completed");

  await new Promise((resolve) => setImmediate(resolve));
});

test("correcting the English after the preview blocks the publish until it is rebuilt", async (context) => {
  const { server, database, call } = await publisher();
  context.after(() => server.close());
  const lease = () => new Date(Date.now() + 10 * 60_000);

  const { draft } = await call("POST", "/api/drafts", {
    title: "Bears 28-34 Bills", description: "Resumen.", body: "Chicago perdio en Buffalo.",
    category: "Chicago Bears", season: 2026, tags: ["NFL"], status: "draft", featuredImage: {},
  });

  const queuedTranslation = await call("POST", `/api/drafts/${draft.articleId}/translation`, { expectedRevision: 1 });
  const english = { title: "Bears 28-34 Bills", description: "Offensive breakdowns, fumble, and poor clock management.", body: "Chicago lost in Buffalo.", narrationScript: "Chicago lost in Buffalo." };
  startDatabaseTranslation(database, queuedTranslation.translation.jobId, "systemd", lease());
  completeDatabaseTranslation(database, {
    jobId: queuedTranslation.translation.jobId, result: english,
    provenance: { model: "qwen3-8b" }, artifactPath: "result.json",
    checksumSha256: sha256(JSON.stringify(english)),
  });

  const audioSha = {};
  for (const locale of ["es", "en"]) {
    const queued = await call("POST", `/api/drafts/${draft.articleId}/audio/${locale}`, { expectedRevision: 1 });
    const jobId = queued.audio.jobs[locale].jobId;
    audioSha[locale] = sha256(`${locale} bytes`);
    startDatabaseAudio(database, jobId, "systemd", lease());
    completeDatabaseAudio(database, {
      jobId, result: { sha256: audioSha[locale], bytes: 10, durationSeconds: 61 },
      artifactPath: `${locale}.mp3`, checksumSha256: audioSha[locale],
    });
  }

  const buildPreview = async () => {
    const queued = await call("POST", `/api/drafts/${draft.articleId}/release`, { expectedRevision: 1 });
    const current = await call("GET", `/api/drafts/${draft.articleId}/translation`);
    const manifest = {
      schemaVersion: 1, commit: "a".repeat(40), deployment: "disabled",
      prose: articleProseDigest({ draft, translation: current.translation }),
      assets: {
        esAudio: { path: "public/audio/es.mp3", sha256: audioSha.es },
        enAudio: { path: "public/audio/en.mp3", sha256: audioSha.en },
      },
    };
    startDatabaseRelease(database, queued.release.jobId, lease());
    completeDatabaseRelease(database, queued.release.jobId, manifest, sha256(JSON.stringify(manifest)));
  };
  await buildPreview();
  assert.equal((await call("GET", `/api/drafts/${draft.articleId}/release`)).drift, null);

  // One corrected word in the English description, saved from the only panel
  // that can edit it — which is the panel that invalidates the preview. On
  // 2026-12-22 this dead-ended a publication: Publish stayed lit and failed.
  await call("PUT", `/api/drafts/${draft.articleId}/translation`, {
    expectedRevision: 1,
    result: { ...english, description: "Offensive breakdowns, dropped passes, and poor clock management." },
  });

  // The drift is now reported with the preview, so the page can refuse up
  // front instead of lighting a button that cannot work.
  const drifted = await call("GET", `/api/drafts/${draft.articleId}/release`);
  assert.match(drifted.drift, /inglés/);

  // And publishing is refused, whatever the page does.
  await assert.rejects(
    () => call("POST", `/api/drafts/${draft.articleId}/publish`, { expectedRevision: 1 }),
    /vista previa/,
    "a preview built before the correction must not publish",
  );

  // Rebuilding the preview is what clears it, and then the publish goes.
  await buildPreview();
  assert.equal((await call("GET", `/api/drafts/${draft.articleId}/release`)).drift, null);
  const queuedDeployment = await call("POST", `/api/drafts/${draft.articleId}/publish`, { expectedRevision: 1 });
  const deploymentId = queuedDeployment.deployment.jobId;
  startDatabaseDeployment(database, deploymentId);
  completeDatabaseDeployment(database, deploymentId, {
    schemaVersion: 1, environment: "production", jobId: deploymentId.replace(/^deploy-/, ""),
    url: "https://def456.fanaticosos-web.pages.dev", validatedAt: new Date().toISOString(),
  });
  const published = await call("GET", `/api/drafts/${draft.articleId}/publish`);
  assert.equal(published.published.draftRevision, 1);

  await new Promise((resolve) => setImmediate(resolve));
});
