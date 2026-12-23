#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { proofText } from "../../publisher/lib/release-proof.mjs";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { articleProseDigest, serializeArticlePair } from "../../publisher/lib/release.mjs";
import { closeDatabase, openDatabase } from "../../publisher/lib/database.mjs";
import { readDatabaseDraft } from "../../publisher/lib/database-drafts.mjs";
import { readDatabaseTranslationState } from "../../publisher/lib/database-translations.mjs";
import { readDatabaseAudioState } from "../../publisher/lib/database-audio.mjs";
import { readDatabaseReleaseImageArtifact } from "../../publisher/lib/database-releases.mjs";
import { siteSettingsSchema } from "../../src/lib/siteSettingsSchema.mjs";

const execute = promisify(execFile);

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index < 0 || !process.argv[index + 1]) throw new Error(`${name} is required`);
  return resolve(process.argv[index + 1]);
}

function optionalArgument(name) {
  const index = process.argv.indexOf(name);
  return index < 0 ? null : resolve(process.argv[index + 1]);
}

function validateRequest(value) {
  if (value?.schemaVersion !== 1) throw new Error("release request schemaVersion must be 1");
  if (!/^[0-9a-f-]{36}$/.test(value.articleId)) throw new Error("release articleId is invalid");
  if (!Number.isInteger(value.draftRevision) || value.draftRevision < 1) throw new Error("release draftRevision is invalid");
  if (typeof value.publishedAt !== "string" || Number.isNaN(Date.parse(value.publishedAt))) throw new Error("release publishedAt is invalid");
  if (!/^[0-9a-f]{40}$/.test(value.sourceCommit ?? "")) throw new Error("release sourceCommit is invalid");
  if (value.settings !== undefined) siteSettingsSchema.parse(value.settings);
  return value;
}



async function json(path) { return JSON.parse(await readFile(path, "utf8")); }
async function sha256(path) { return createHash("sha256").update(await readFile(path)).digest("hex"); }
async function optionalFile(path) {
  return readFile(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function repositoryCommit(repository) {
  const { stdout } = await execute("git", ["-C", repository, "rev-parse", "HEAD"]);
  return stdout.trim();
}

async function requireCleanSource(repository, expectedCommit) {
  if (await repositoryCommit(repository) !== expectedCommit) throw new Error("release source commit changed before assembly");
  await execute("git", ["-C", repository, "diff", "--quiet"]);
  await execute("git", ["-C", repository, "diff", "--cached", "--quiet"]);
}

async function directorySha256(root) {
  const hash = createHash("sha256");
  async function visit(directory, prefix = "") {
    // Match Python's deterministic ordinal ordering in the deployment verifier.
    // Locale-sensitive ordering can place punctuation differently (for example, dynamic
    // route filenames beginning with '['), producing a different tree digest.
    for (const entry of await readdir(directory, { withFileTypes: true }).then((items) => items.sort((a, b) => (
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    )))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path, relative);
      else if (entry.isFile()) {
        hash.update(relative); hash.update("\0"); hash.update(await readFile(path)); hash.update("\0");
      } else throw new Error(`release function source is not a regular file: ${relative}`);
    }
  }
  await visit(root);
  return hash.digest("hex");
}

async function main() {
  const requestPath = argument("--request");
  const repository = argument("--repository");
  const publisherRoot = argument("--publisher-root");
  const jobsRoot = argument("--jobs-root");
  const releasesRoot = argument("--releases-root");
  const output = argument("--output");
  const databasePath = optionalArgument("--database");
  const request = validateRequest(await json(requestPath));
  if (process.argv.includes("--validate-only")) return;
  await requireCleanSource(repository, request.sourceCommit);
  let draft; let translation; let audio; let imageArtifact;
  if (databasePath) {
    const database = await openDatabase(databasePath, { readOnly: true, migrate: false });
    try {
      draft = readDatabaseDraft(database, request.articleId);
      translation = readDatabaseTranslationState(database, request.articleId);
      audio = readDatabaseAudioState(database, request.articleId);
      imageArtifact = readDatabaseReleaseImageArtifact(database, basename(dirname(requestPath)));
    } finally { closeDatabase(database); }
  } else {
    draft = await json(join(publisherRoot, "drafts", `${request.articleId}.json`));
    translation = await json(join(publisherRoot, "states", `${request.articleId}.json`));
    audio = await json(join(publisherRoot, "states", `audio-${request.articleId}.json`));
  }
  const settings = await json(join(repository, "config", "publisher", "defaults.json"));
  if (draft.revision !== request.draftRevision) throw new Error("release request is stale");
  const release = serializeArticlePair({ draft, translation, audio, settings, publishedAt: request.publishedAt });
  await lstat(output).then(() => { throw new Error("release output already exists"); }, (error) => { if (error.code !== "ENOENT") throw error; });
  const temporary = `${output}.building`;
  await lstat(temporary).then(() => { throw new Error("release staging already exists"); }, (error) => { if (error.code !== "ENOENT") throw error; });
  await cp(repository, temporary, {
    recursive: true,
    filter: (source) => ![".git", ".astro", "node_modules", "dist"].includes(basename(source)),
  });
  await requireCleanSource(repository, request.sourceCommit);
  const selected = join(releasesRoot, "current");
  const hasSelectedRelease = await lstat(selected).then((value) => value.isSymbolicLink()).catch((error) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const baseReleaseJobId = hasSelectedRelease ? basename(dirname(await realpath(selected))) : null;
  if (hasSelectedRelease) {
    for (const relative of ["src/content/articles", "src/data/game-center.json", "public/audio", "public/images", "public/uploads"]) {
      const source = join(selected, relative);
      const exists = await lstat(source).then(() => true).catch((error) => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) await cp(source, join(temporary, relative), { recursive: true, force: true });
    }
  }
  const stageModules = join(temporary, "node_modules");
  const repositoryModules = join(repository, "node_modules");
  await mkdir(stageModules, { mode: 0o700 });
  for (const entry of await readdir(repositoryModules)) {
    if ([".astro", ".vite"].includes(entry)) continue;
    await symlink(join(repositoryModules, entry), join(stageModules, entry));
  }
  for (const [relative, contents] of Object.entries(release.files)) {
    const target = join(temporary, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents, { encoding: "utf8", mode: 0o600 });
  }
  const siteSettings = request.settings
    ? Buffer.from(`${JSON.stringify(siteSettingsSchema.parse(request.settings), null, 2)}\n`)
    : await optionalFile(join(publisherRoot, "site-settings.json"));
  if (siteSettings) {
    await writeFile(join(temporary, "src", "data", "site-settings.json"), siteSettings, { mode: 0o600 });
  }
  const copiedAssets = {};
  for (const [key, asset] of Object.entries(release.assets)) {
    let source;
    if (key === "image") {
      if (databasePath) {
        const allowed = join(publisherRoot, "artifacts", "images") + "/";
        source = resolve(imageArtifact?.path ?? "");
        if (!imageArtifact || !source.startsWith(allowed)) throw new Error("accepted image is outside the private artifact store");
      } else {
        const uploadName = basename(asset.sourcePath);
        if (asset.sourcePath !== `/uploads/${uploadName}`) throw new Error("featured image is outside the private upload store");
        source = join(publisherRoot, "uploads", uploadName);
      }
    } else if (asset.sourcePath) {
      const allowed = join(publisherRoot, "artifacts", "audio") + "/";
      source = resolve(asset.sourcePath);
      if (!source.startsWith(allowed)) throw new Error("accepted audio is outside the private artifact store");
    } else {
      source = join(jobsRoot, asset.sourceJobId, "audio", asset.file);
    }
    const target = join(temporary, asset.publicPath);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { force: true });
    copiedAssets[key] = { path: asset.publicPath, sha256: await sha256(target) };
  }
  const environment = {
    ...process.env,
    NODE_ENV: "production",
    FANATICOSOS_PRIVATE_RELEASE_BUILD: "1",
    FANATICOSOS_RELEASE_ARTICLE_ID: request.articleId,
  };
  const { stdout, stderr } = await execute("/opt/nodejs/current/bin/npm", ["run", "build"], { cwd: temporary, env: environment, maxBuffer: 10_000_000 });
  const slugs = {
    es: Object.keys(release.files).length && release.files[`src/content/articles/es/${request.articleId}.md`].match(/\nslug: ([^\n]+)/)?.[1],
    en: release.files[`src/content/articles/en/${request.articleId}.md`].match(/\nslug: ([^\n]+)/)?.[1],
  };
  // What the live article page has to say for itself.
  //
  // Production validation checks the two article routes for a successful,
  // non-empty response and nothing more, because Cloudflare may transform HTML
  // at the edge and a checksum would be wrong. That leaves the one thing the
  // owner checks by eye unchecked by anything: a stale page answering 200 at
  // the same URL passes. So each route carries a run of its own description,
  // proved here against the page that was actually built. If neither the
  // description nor the title survives into the HTML, the route carries no
  // expectation and validation stays exactly as permissive as it is today:
  // this can make a publication prove more, never fail for less.
  const expectations = {};
  const routePaths = { es: `/blog/${slugs.es}/`, en: `/en/blog/${slugs.en}/` };
  const routeFiles = {
    es: join(temporary, "dist", "blog", slugs.es, "index.html"),
    en: join(temporary, "dist", "en", "blog", slugs.en, "index.html"),
  };
  for (const [locale, route] of Object.entries(routeFiles)) {
    const metadata = await lstat(route);
    if (!metadata.isFile()) throw new Error(`release route is missing: ${route}`);
    const html = await readFile(route, "utf8");
    const source = locale === "es" ? draft : translation?.result;
    const proof = [source?.description, source?.title]
      .map((value) => proofText(value))
      .find((value) => value && html.includes(value));
    if (proof) expectations[routePaths[locale]] = proof;
  }
  const requiredStaticFiles = [
    "dist/index.html", "dist/blog/index.html", "dist/participa/index.html",
    "dist/admin/invitados/index.html", "dist/assets/nfl-logos/chi.png",
  ];
  for (const relative of requiredStaticFiles) {
    const metadata = await stat(join(temporary, relative));
    if (!metadata.isFile() || metadata.size === 0) throw new Error(`complete release file is missing: ${relative}`);
  }
  const logoFiles = (await readdir(join(temporary, "dist", "assets", "nfl-logos"))).filter((name) => name.endsWith(".png"));
  if (logoFiles.length !== 32) throw new Error("complete release must contain exactly 32 NFL logos");
  const functionsSha256 = await directorySha256(join(temporary, "functions"));
  const manifest = {
    schemaVersion: 1, articleId: request.articleId, draftRevision: request.draftRevision,
    baseReleaseJobId,
    publishedAt: request.publishedAt, timezone: settings.timezone, commit: request.sourceCommit,
    routes: routePaths,
    expectations,
    assets: copiedAssets,
    prose: articleProseDigest({ draft, translation }),
    application: {
      functionsSha256, nflLogoCount: logoFiles.length,
      requiredPaths: ["/", "/blog/", "/participa/", "/admin/invitados/", "/assets/nfl-logos/chi.png", "/api/participa/config"],
    },
    homepageSha256: await sha256(join(temporary, "dist", "index.html")),
    buildCompletedAt: new Date().toISOString(),
    buildLog: `${stdout}${stderr}`.slice(-20_000), deployment: "disabled",
  };
  await writeFile(join(temporary, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await rename(temporary, output);
  console.log(`PASS: Private release built for ${request.articleId}.`);
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
