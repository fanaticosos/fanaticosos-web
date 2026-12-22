#!/usr/bin/env node

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { closeDatabase, openDatabase } from "./lib/database.mjs";
import { databaseDraftStore, filesystemDraftStore } from "./lib/draft-store.mjs";
import { contentTypeForName, MAX_IMAGE_BYTES, saveImage } from "./lib/uploads.mjs";
import { acknowledgeAllNotifications, acknowledgeNotification, createNotification, listNotifications } from "./lib/notifications.mjs";
import { databaseTranslationStore, filesystemTranslationStore } from "./lib/translation-store.mjs";
import { databaseAudioStore, filesystemAudioStore } from "./lib/audio-store.mjs";
import { translationAcceptedForDraft, translationSourceRevision } from "./lib/translation-jobs.mjs";
import { audioPolicyIsCurrent, ttsPolicyRevision, ttsPolicyRevisions, ttsRequestForLocale, ttsRequestsForDraft } from "./lib/tts-jobs.mjs";
import { ttsPreflight } from "./lib/tts-preflight.mjs";
import { previewErrorPage, previewPage, renderMarkdown } from "./lib/preview.mjs";
import { articleProseDigest } from "./lib/release.mjs";
import { publicationProblems } from "./lib/publication-checks.mjs";
import { rebaseReusableArtifacts } from "./lib/artifact-revisions.mjs";
import { databaseReleaseStore, filesystemReleaseStore } from "./lib/release-store.mjs";
import { databaseDeploymentStore, filesystemDeploymentStore } from "./lib/deployment-store.mjs";
import { resolveWeeklySong } from "./lib/music-settings.mjs";
import { databaseMusicStore, filesystemMusicStore } from "./lib/music-store.mjs";
import { databaseAudiogramStore, filesystemAudiogramStore } from "./lib/audiogram-store.mjs";
import { audiogramInputSignature, audiogramRequestForDraft } from "./lib/audiogram-jobs.mjs";
import { MAX_SPANISH_AUDIO_BYTES } from "./lib/spanish-audio-upload.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SETTINGS = join(HERE, "..", "config", "publisher", "defaults.json");
const DEFAULT_TTS_PRODUCTION = join(HERE, "..", "config", "tts", "production.json");
const DEFAULT_TTS_PRONUNCIATIONS = join(HERE, "..", "config", "tts", "pronunciations.json");
const DEFAULT_TTS_AZURE_ENTITIES = join(HERE, "..", "config", "tts", "azure-nfl-entities.json");
const DEFAULT_TTS_ENTITY_DATABASE = join(HERE, "..", "config", "tts", "nfl-entities.json");
const DEFAULT_TTS_SPANISH_TERMS = join(HERE, "..", "config", "tts", "spanish-nfl-terms.json");
const DEFAULT_TTS_ELEVENLABS = join(HERE, "..", "config", "tts", "elevenlabs-production.json");
const DEFAULT_SITE_SETTINGS = join(HERE, "..", "src", "data", "site-settings.json");
const UUID_PATH = /^\/api\/drafts\/([0-9a-f-]{36})$/;
const TRANSLATION_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/translation$/;
const AUDIO_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/audio(?:\/(es|en))?$/;
const TTS_PREFLIGHT_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/tts-preflight$/;
const AUDIOGRAM_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/audiogram(?:\/(video))?$/;
const RELEASE_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/release$/;
const PUBLISH_PATH = /^\/api\/drafts\/([0-9a-f-]{36})\/publish$/;
const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/narration-from-markdown.js", ["narration-from-markdown.js", "text/javascript; charset=utf-8"]],
  ["/music.html", ["music.html", "text/html; charset=utf-8"]],
  ["/music.js", ["music.js", "text/javascript; charset=utf-8"]],
  ["/seo.js", ["seo.js", "text/javascript; charset=utf-8"]],
  ["/workflow-state.js", ["workflow-state.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/preview.css", ["preview.css", "text/css; charset=utf-8"]],
]);

function json(response, status, value) {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

async function readOptionalState(readState) {
  try {
    return await readState();
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export function releaseWithFreshness(release, audio, draft) {
  if (!release || release.status !== "completed") return release;
  const current = audio?.status === "completed"
    && release.draftRevision === draft?.revision
    && (!release.manifest?.assets?.esAudio || release.manifest.assets.esAudio.sha256 === audio.jobs?.es?.result?.sha256)
    && release.manifest?.assets?.enAudio?.sha256 === audio.jobs?.en?.result?.sha256;
  return current ? release : { ...release, status: "stale" };
}

export function staleAudioLocales(audio, requests, currentPolicyRevision) {
  return ["es", "en"].filter((locale) => (audio?.jobs?.[locale] || audio?.sourceRevisions?.[locale]) && (
    !audioPolicyIsCurrent(audio, locale, currentPolicyRevision)
    || !requests?.[locale]
    || audio?.sourceRevisions?.[locale] !== requests[locale].sourceRevision
  ));
}

export function audioWithFreshness(audio, requests, currentPolicyRevision) {
  if (!audio || audio.status !== "completed") return audio;
  const staleLocales = staleAudioLocales(audio, requests, currentPolicyRevision);
  return staleLocales.length ? { ...audio, status: "stale", staleLocales } : audio;
}

// The release carries a checksum of the prose it was built from. Comparing it
// against the prose held right now is the only thing that proves the text
// about to go live is the text the owner has seen: matching revision numbers
// do not, because two releases of one revision can hold different English.
export function proseDrift(recorded, current) {
  if (!recorded?.es || !recorded?.en) {
    return "Esta vista previa se creó antes de que se registrara el texto; vuelve a crearla antes de publicar.";
  }
  const stale = [recorded.es !== current.es && "español", recorded.en !== current.en && "inglés"].filter(Boolean);
  if (stale.length === 0) return null;
  return `El texto en ${stale.join(" y ")} cambió después de crear esta vista previa; vuelve a crearla antes de publicar.`;
}

export function releaseArtifactsEligible({ draft, audio, requests, release, deployment, currentPolicyRevision }) {
  if (audio?.status === "completed" && staleAudioLocales(audio, requests, currentPolicyRevision).length === 0) return true;

  const exactReleasedArtifact = audio?.status === "completed"
    && audio.draftRevision === draft.revision
    && release?.status === "completed"
    && release.draftRevision === draft.revision
    && deployment?.status === "completed"
    && deployment.draftRevision === draft.revision
    && deployment.releaseJobId === release.jobId
    && (!release.manifest?.assets?.esAudio || release.manifest.assets.esAudio.sha256 === audio.jobs?.es?.result?.sha256)
    && release.manifest?.assets?.enAudio?.sha256 === audio.jobs?.en?.result?.sha256;
  if (exactReleasedArtifact) return true;

  const deployedAt = Date.parse(deployment?.receipt?.validatedAt ?? "");
  return audio?.status === "completed"
    && audio.draftRevision === draft.revision
    && deployment?.status === "completed"
    && deployment.draftRevision === draft.revision
    && Number.isFinite(deployedAt)
    && ["es", "en"].every((locale) => {
      const result = audio.jobs?.[locale]?.result;
      const generatedAt = Date.parse(result?.generatedAt ?? "");
      return /^[0-9a-f]{64}$/.test(result?.sha256 ?? "")
        && result?.sourceRevision === audio.sourceRevisions?.[locale]
        && Number.isFinite(generatedAt)
        && generatedAt <= deployedAt;
    });
}

export function translationWithFreshness(translation, draft) {
  if (!translation || translation.status !== "completed") return translation;
  if (!translationAcceptedForDraft(translation, draft)) return { ...translation, status: "stale" };
  if (!translation.sourceRevision) return translation;
  return translation.sourceRevision !== translationSourceRevision(draft)
    ? { ...translation, sourceChangedSinceReview: true }
    : translation;
}

export function audiogramWithFreshness(audiogram, draft, audio) {
  if (!audiogram || audiogram.status !== "completed") return audiogram;
  let current = false;
  if (audiogram.inputSignature && audio?.jobs?.es?.status === "completed") {
    current = audiogram.inputSignature === audiogramInputSignature(audiogramRequestForDraft(draft, audio));
  } else {
    current = audiogram.draftRevision === draft.revision
      && audiogram.audioSha256 === audio?.jobs?.es?.result?.sha256;
  }
  return current ? audiogram : { ...audiogram, status: "stale" };
}

export function audiogramRequiresWork(audiogram) {
  return ["queued", "running"].includes(audiogram?.status);
}

export function audioByteRange(value, size) {
  if (!value) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value);
  if (!match) throw new Error("audio byte range is invalid");
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) {
    throw new Error("audio byte range is unsatisfiable");
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// The publisher is reachable only over NetBird, but the owner's browser is
// also on that network. A page from any other site could otherwise submit a
// cross-site form to it. Every state-changing request must therefore prove it
// came from the publisher's own origin (or from a non-browser client that
// sends no browser provenance headers at all).
export function crossSiteRejection(request) {
  if (READ_METHODS.has(request.method)) return null;
  const site = request.headers["sec-fetch-site"];
  if (site && !["same-origin", "none"].includes(site)) return "cross-site requests are not allowed";
  const origin = request.headers.origin;
  if (origin === undefined) return null;
  if (origin === "null") return "cross-site requests are not allowed";
  let originHost;
  try { originHost = new URL(origin).host; } catch { return "request origin is invalid"; }
  const host = String(request.headers.host ?? "");
  if (!host || originHost.toLowerCase() !== host.toLowerCase()) return "request origin does not match the publisher";
  return null;
}

export function isJsonContentType(value) {
  const type = String(value ?? "").split(";", 1)[0].trim().toLowerCase();
  return type === "application/json";
}

async function requestJson(request) {
  if (!isJsonContentType(request.headers["content-type"])) {
    throw new Error("request body must be sent as application/json");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error("request body is too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("request body must be valid JSON");
  }
}

async function requestBuffer(request, maximum) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw new Error("upload is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createPublisherServer({
  draftsRoot,
  draftStore = filesystemDraftStore(draftsRoot),
  uploadsRoot = join(dirname(draftsRoot), "uploads"),
  settingsPath = DEFAULT_SETTINGS,
  notificationsRoot = join(dirname(draftsRoot), "notifications"),
  queueRoot = join(dirname(draftsRoot), "queue"),
  statesRoot = join(dirname(draftsRoot), "states"),
  jobsRoot = join(dirname(dirname(draftsRoot)), "jobs"),
  translationStore = filesystemTranslationStore({ queueRoot, statesRoot, jobsRoot }),
  audioStore = filesystemAudioStore({ queueRoot, statesRoot, jobsRoot }),
  releasesRoot = join(dirname(draftsRoot), "releases"),
  releaseStore = filesystemReleaseStore({ queueRoot, statesRoot, releasesRoot }),
  deploymentStore = filesystemDeploymentStore({ queueRoot, statesRoot, releasesRoot }),
  audiogramStore = filesystemAudiogramStore({ queueRoot, statesRoot, jobsRoot }),
  ttsProductionPath = DEFAULT_TTS_PRODUCTION,
  ttsPronunciationsPath = DEFAULT_TTS_PRONUNCIATIONS,
  ttsAzureEntitiesPath = DEFAULT_TTS_AZURE_ENTITIES,
  ttsEntityDatabasePath = DEFAULT_TTS_ENTITY_DATABASE,
  ttsSpanishTermsPath = DEFAULT_TTS_SPANISH_TERMS,
  ttsElevenLabsPath = DEFAULT_TTS_ELEVENLABS,
  siteSettingsPath = join(draftsRoot, "site-settings.json"),
  siteSettingsFallbackPath = DEFAULT_SITE_SETTINGS,
  musicResolver = resolveWeeklySong,
  musicStore = filesystemMusicStore({ settingsPath: siteSettingsPath, fallbackPath: siteSettingsFallbackPath,
    queueRoot, statesRoot, releasesRoot, resolver: musicResolver }),
  artifactRebaser = (draft) => rebaseReusableArtifacts({ draft, statesRoot }),
}) {
  async function currentTtsReferences() {
    const [azureEntities, entityDatabase] = await Promise.all([
      readFile(ttsAzureEntitiesPath, "utf8").then(JSON.parse),
      readFile(ttsEntityDatabasePath, "utf8").then(JSON.parse),
    ]);
    return { azureEntities, entityDatabase };
  }
  async function currentTtsPreflight(draft) {
    const [{ azureEntities, entityDatabase }, spanishTerms] = await Promise.all([
      currentTtsReferences(),
      readFile(ttsSpanishTermsPath, "utf8").then(JSON.parse),
    ]);
    return ttsPreflight(draft, entityDatabase, azureEntities, spanishTerms);
  }
  async function currentTtsPolicyRevision() {
    const [production, pronunciations, azureEntities, entityDatabase, spanishTerms, elevenLabs] = await Promise.all([
      readFile(ttsProductionPath, "utf8").then(JSON.parse),
      readFile(ttsPronunciationsPath, "utf8").then(JSON.parse),
      readFile(ttsAzureEntitiesPath, "utf8").then(JSON.parse),
      readFile(ttsEntityDatabasePath, "utf8").then(JSON.parse),
      readFile(ttsSpanishTermsPath, "utf8").then(JSON.parse),
      readFile(ttsElevenLabsPath, "utf8").then(JSON.parse),
    ]);
    // Per-locale revisions decide freshness. The legacy combined revision is
    // still returned so audio generated before the split stays current until
    // one of its real generation inputs changes.
    return {
      ...ttsPolicyRevisions({ production, pronunciations, elevenLabs }),
      legacy: ttsPolicyRevision(production, pronunciations, { azureEntities, entityDatabase }, spanishTerms, elevenLabs),
    };
  }
  async function translationCompleted(state) {
    await createNotification(notificationsRoot, {
      level: "success", event: "translation-completed", articleId: state.articleId,
      message: "La versión en inglés está lista para revisar. Los audios solo se generarán cuando se soliciten explícitamente.",
    });
  }
  async function translationFailed(state) {
    await createNotification(notificationsRoot, {
      level: "error", event: "translation-failed", articleId: state.articleId,
      message: `La traducción se detuvo: ${state.error}`,
    });
  }
  async function audioCompleted(state) {
    const regeneratedLanguage = state.regeneratedLocale === "en" ? "inglés" : "español";
    await createNotification(notificationsRoot, {
      level: "success", event: state.workflow === "audio-regeneration" ? `audio-${state.regeneratedLocale}-regeneration` : "audio-completed", articleId: state.articleId,
      message: state.workflow === "preview"
        ? "Los audios están listos; la vista previa se valida automáticamente."
        : state.workflow === "audio-regeneration"
          ? `El audio en ${regeneratedLanguage} regenerado está listo en el reproductor de este borrador.`
          : "Los audios en español e inglés están listos para escuchar.",
      replacePending: state.workflow === "audio-regeneration",
    });
    if (state.workflow !== "audio-regeneration" || state.regeneratedLocale === "es") {
      const draft = await draftStore.read(state.articleId);
      const audiogram = await audiogramStore.queue({ draft, audio: state });
      if (audiogramRequiresWork(audiogram)) {
        await createNotification(notificationsRoot, { level: "info", event: "audiogram-started", articleId: state.articleId, message: "Creando el video completo para YouTube automáticamente.", replacePending: true });
      }
    }
    if (!["preview", "spanish-upload"].includes(state.workflow)) return;
    const [draft, translation, settings] = await Promise.all([
      draftStore.read(state.articleId), translationStore.read(state.articleId),
      musicStore.settings(),
    ]);
    const release = await releaseStore.queue({ draft, translation, audio: state, settings });
    await createNotification(notificationsRoot, {
      level: "info", event: "release-started", articleId: state.articleId,
      message: `Validación privada iniciada automáticamente: ${draft.title}`,
    });
    return release;
  }
  async function audiogramCompleted(state) {
    await createNotification(notificationsRoot, { level: "success", event: "audiogram-completed", articleId: state.articleId, message: "El video completo para YouTube está listo para revisar y descargar.", replacePending: true });
  }
  async function audiogramFailed(state) {
    await createNotification(notificationsRoot, { level: "error", event: "audiogram-failed", articleId: state.articleId, message: `El video para YouTube se detuvo: ${state.error}`, replacePending: true });
  }
  async function audioFailed(state) {
    const regeneratedLanguage = state.regeneratedLocale === "en" ? "inglés" : "español";
    await createNotification(notificationsRoot, {
      level: "error", event: state.workflow === "audio-regeneration" ? `audio-${state.regeneratedLocale}-regeneration` : "audio-failed", articleId: state.articleId,
      message: `${state.workflow === "audio-regeneration" ? `La regeneración del audio en ${regeneratedLanguage}` : "La generación de audio"} se detuvo: ${state.error}`,
      replacePending: state.workflow === "audio-regeneration",
    });
  }
  async function releaseCompleted(state) {
    await createNotification(notificationsRoot, {
      level: "success", event: "release-completed", articleId: state.articleId,
      message: "La vista previa privada está lista para revisar; todavía no está publicada.",
    });
  }
  async function releaseFailed(state) {
    await createNotification(notificationsRoot, {
      level: "error", event: "release-failed", articleId: state.articleId,
      message: `La preparación privada se detuvo: ${state.error}`,
    });
  }
  let reconciliationPromise = null;
  async function reconcilePublisherJobs() {
    if (reconciliationPromise) return reconciliationPromise;
    reconciliationPromise = (async () => {
    const operations = [
      ["translations", () => translationStore.reconcile({ onComplete: translationCompleted, onFailure: translationFailed })],
      ["audio", () => audioStore.reconcile({ onComplete: audioCompleted, onFailure: audioFailed })],
      ["audiograms", () => audiogramStore.reconcile({ onComplete: audiogramCompleted, onFailure: audiogramFailed })],
      ["releases", () => releaseStore.reconcile({ onComplete: releaseCompleted, onFailure: releaseFailed })],
    ];
    const failures = [];
    for (const [name, operation] of operations) {
      try {
        await operation();
      } catch (error) {
        failures.push({ name, error });
        console.error(`publisher ${name} reconciliation failed`, error);
      }
    }
    return failures;
    })();
    try { return await reconciliationPromise; }
    finally { reconciliationPromise = null; }
  }
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://publisher.local");
      const rejection = crossSiteRejection(request);
      if (rejection) return json(response, 403, { error: rejection });
      if (request.method === "GET" && url.pathname === "/health") {
        return json(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && url.pathname === "/api/settings") {
        const settings = JSON.parse(await readFile(settingsPath, "utf8"));
        if (settings.schemaVersion !== 1) throw new Error("publisher settings are invalid");
        return json(response, 200, { settings });
      }
      if (request.method === "GET" && url.pathname === "/api/music") {
        return json(response, 200, { settings: await musicStore.settings(), publication: await musicStore.publication() });
      }
      if (request.method === "POST" && url.pathname === "/api/markdown-preview") {
        const value = await requestJson(request);
        if (typeof value.markdown !== "string") throw new Error("El texto del artículo es obligatorio.");
        return json(response, 200, { html: renderMarkdown(value.markdown) });
      }
      if (request.method === "PUT" && url.pathname === "/api/music") {
        const value = await requestJson(request);
        if (typeof value.weeklySongUrl !== "string") throw new Error("El enlace de la canción es obligatorio.");
        const settings = await musicStore.save(value.weeklySongUrl);
        await musicStore.publication();
        const publication = await musicStore.queue(settings);
        await createNotification(notificationsRoot, { level: "info", event: "music-publication-started", message: `Publicación de la canción iniciada: ${settings.music.weeklySong.title}` });
        return json(response, 202, { settings, publication });
      }
      if (request.method === "GET" && url.pathname === "/api/notifications") {
        return json(response, 200, { notifications: await listNotifications(notificationsRoot) });
      }
      if (request.method === "POST" && url.pathname === "/api/notifications/acknowledge-all") {
        return json(response, 200, { acknowledged: await acknowledgeAllNotifications(notificationsRoot) });
      }
      const notificationMatch = /^\/api\/notifications\/([0-9a-f-]{36})\/acknowledge$/.exec(url.pathname);
      if (notificationMatch && request.method === "POST") {
        const notification = await acknowledgeNotification(notificationsRoot, notificationMatch[1]);
        return json(response, 200, { notification });
      }
      if (request.method === "GET" && STATIC_FILES.has(url.pathname)) {
        const [name, contentType] = STATIC_FILES.get(url.pathname);
        const body = await readFile(join(HERE, "public", name));
        response.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": body.length,
          "Cache-Control": "no-store",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' data: https://music.fanaticosos.com https://musica.fanaticosos.com; media-src 'self' https://music.fanaticosos.com https://musica.fanaticosos.com; style-src 'self'; script-src 'self'",
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
        });
        return response.end(body);
      }
      const previewMatch = /^\/preview\/([0-9a-f-]{36})\/(es|en)$/.exec(url.pathname);
      if (previewMatch && request.method === "GET") {
        try {
          const draft = await draftStore.read(previewMatch[1]);
          const draftOnly = url.searchParams.get("draft") === "1";
          if (!draftOnly) await artifactRebaser(draft);
          const [translation, audio, settings] = await Promise.all([
            draftOnly ? readOptionalState(() => translationStore.read(previewMatch[1])) : translationStore.read(previewMatch[1]),
            draftOnly ? readOptionalState(() => audioStore.read(previewMatch[1])) : audioStore.read(previewMatch[1]),
            readFile(settingsPath, "utf8").then(JSON.parse),
          ]);
          if (!draftOnly) {
            const requests = ttsRequestsForDraft(draft, translation);
            if (staleAudioLocales(audio, requests, await currentTtsPolicyRevision()).length) throw new Error("preview audio is stale");
          }
          const body = Buffer.from(previewPage({ draft, translation, audio, locale: previewMatch[2], settings, draftOnly }));
          response.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length,
            "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'none'",
            "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
          });
          return response.end(body);
        } catch {
          const body = Buffer.from(previewErrorPage());
          response.writeHead(409, {
            "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length,
            "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'none'",
            "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
          });
          return response.end(body);
        }
      }
      if (url.pathname === "/api/drafts" && request.method === "GET") {
        return json(response, 200, { drafts: await draftStore.list() });
      }
      if (url.pathname === "/api/drafts" && request.method === "POST") {
        const draft = await draftStore.create(await requestJson(request));
        return json(response, 201, { draft });
      }
      if (url.pathname === "/api/uploads" && request.method === "POST") {
        const contentType = request.headers["content-type"]?.split(";", 1)[0] ?? "";
        if (contentType === "audio/mpeg") {
          const articleId = url.searchParams.get("articleId") ?? String(request.headers["x-article-id"] ?? "");
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(articleId)) {
            throw new Error("El identificador del borrador no es válido.");
          }
          let draft;
          try { draft = await draftStore.read(articleId); } catch (error) { throw new Error(`No se encontró el borrador indicado (${error.code || "error"}).`); }
          const expectedRevision = Number(url.searchParams.get("revision") ?? request.headers["x-draft-revision"]);
          if (expectedRevision !== draft.revision) throw new Error("Guarda el borrador actual antes de subir el MP3 en español.");
          let translation;
          try { translation = await translationStore.read(draft.articleId); } catch (error) { throw new Error(`No se encontró la traducción actual (${error.code || "error"}).`); }
          const buffer = await requestBuffer(request, MAX_SPANISH_AUDIO_BYTES + 1);
          let audio;
          try { audio = await audioStore.uploadSpanish({ draft, translation, buffer, policyRevision: await currentTtsPolicyRevision() }); } catch (error) { throw new Error(`No se pudo guardar el MP3: ${error.message}`); }
          await createNotification(notificationsRoot, { level: "success", event: "spanish-audio-uploaded", articleId: draft.articleId, message: "El MP3 en español fue validado y guardado.", replacePending: true });
          if (audio.status === "completed") {
            try { await audioCompleted(audio); } catch (error) { throw new Error(`El MP3 se guardó, pero falló la preparación posterior: ${error.message}`); }
          }
          return json(response, 201, { audio });
        }
        const upload = await saveImage(
          uploadsRoot,
          await requestBuffer(request, MAX_IMAGE_BYTES + 1),
          contentType,
        );
        return json(response, 201, { upload });
      }
      const translationMatch = TRANSLATION_PATH.exec(url.pathname);
      if (translationMatch && request.method === "POST") {
        const value = await requestJson(request);
        const draft = await draftStore.read(translationMatch[1]);
        if (value.expectedRevision !== draft.revision) {
          throw new Error("save the current draft revision before translation");
        }
        const translation = await translationStore.queue({ draft, workflow: value.workflow ?? "manual" });
        await createNotification(notificationsRoot, {
          level: "info", event: "translation-started", articleId: draft.articleId,
          message: `Traducción iniciada: ${draft.title}`,
        });
        return json(response, 202, { translation });
      }
      if (translationMatch && request.method === "GET") {
        await translationStore.reconcile({ onComplete: translationCompleted, onFailure: translationFailed });
        const draft = await draftStore.read(translationMatch[1]);
        await artifactRebaser(draft);
        const translation = await readOptionalState(() => translationStore.read(translationMatch[1]));
        return json(response, 200, { translation: translationWithFreshness(translation, draft) });
      }
      if (translationMatch && request.method === "PUT") {
        const value = await requestJson(request);
        const draft = await draftStore.read(translationMatch[1]);
        if (value.expectedRevision !== draft.revision) throw new Error("save the current Spanish draft before correcting English");
        const translation = await translationStore.update(draft.articleId, draft.revision, value.result, draft);
        await createNotification(notificationsRoot, {
          level: "success", event: "translation-corrected", articleId: draft.articleId,
          message: "La corrección en inglés fue guardada; el audio en inglés debe regenerarse.",
        });
        return json(response, 200, { translation });
      }
      const audioMatch = AUDIO_PATH.exec(url.pathname);
      const ttsPreflightMatch = TTS_PREFLIGHT_PATH.exec(url.pathname);
      if (ttsPreflightMatch && request.method === "GET") {
        const draft = await draftStore.read(ttsPreflightMatch[1]);
        return json(response, 200, { preflight: await currentTtsPreflight(draft) });
      }
      if (audioMatch && request.method === "POST" && ["es", "en"].includes(audioMatch[2])) {
        const value = await requestJson(request);
        const draft = await draftStore.read(audioMatch[1]);
        const locale = audioMatch[2];
        const language = locale === "es" ? "español" : "inglés";
        if (value.expectedRevision !== draft.revision) throw new Error(`save the current draft revision before regenerating ${language} audio`);
        const translation = locale === "en"
          ? await translationStore.read(draft.articleId)
          : await readOptionalState(() => translationStore.read(draft.articleId));
        const audio = await audioStore.queueLocale({ draft, translation, locale, policyRevision: await currentTtsPolicyRevision() });
        await createNotification(notificationsRoot, {
          level: "info", event: `audio-${locale}-regeneration`, articleId: draft.articleId,
          message: `Regenerando el audio en ${language}: ${draft.title}`,
          replacePending: true,
        });
        return json(response, 202, { audio });
      }
      if (audioMatch && request.method === "POST" && !audioMatch[2]) {
        const value = await requestJson(request);
        const draft = await draftStore.read(audioMatch[1]);
        if (value.expectedRevision !== draft.revision) throw new Error("save the current draft revision before audio generation");
        if (value.confirmReviewed !== true) throw new Error("review and confirm the English version and both narration scripts before audio generation");
        const translation = await translationStore.read(draft.articleId);
        const audio = await audioStore.queue({ draft, translation, policyRevision: await currentTtsPolicyRevision(), workflow: value.workflow ?? "manual" });
        await createNotification(notificationsRoot, {
          level: "info", event: "audio-started", articleId: draft.articleId,
          message: `Generación de audio en español e inglés iniciada después de la confirmación editorial: ${draft.title}`,
        });
        return json(response, 202, { audio });
      }
      if (audioMatch && request.method === "GET" && !audioMatch[2]) {
        await audioStore.reconcile({ onComplete: audioCompleted, onFailure: audioFailed });
        const draft = await draftStore.read(audioMatch[1]);
        const audio = await readOptionalState(() => audioStore.read(draft.articleId));
        if (!audio) return json(response, 200, { audio: null });
        const [translation, policyRevision] = await Promise.all([
          readOptionalState(() => translationStore.read(draft.articleId)), currentTtsPolicyRevision(),
        ]);
        const requests = { es: ttsRequestForLocale(draft, translation, "es") };
        if (translation) {
          try { requests.en = ttsRequestForLocale(draft, translation, "en"); } catch {}
        }
        return json(response, 200, { audio: audioWithFreshness(audio, requests, policyRevision) });
      }
      if (audioMatch && request.method === "GET" && audioMatch[2]) {
        const state = await audioStore.read(audioMatch[1]);
        const body = await readFile(audioStore.file(state, audioMatch[2]));
        const range = audioByteRange(request.headers.range, body.length);
        const payload = range ? body.subarray(range.start, range.end + 1) : body;
        response.writeHead(range ? 206 : 200, {
          "Content-Type": "audio/mpeg", "Content-Length": payload.length,
          "Accept-Ranges": "bytes",
          ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${body.length}` } : {}),
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        });
        return response.end(payload);
      }
      const audiogramMatch = AUDIOGRAM_PATH.exec(url.pathname);
      if (audiogramMatch && request.method === "POST" && !audiogramMatch[2]) {
        const value = await requestJson(request);
        const [draft, audio] = await Promise.all([draftStore.read(audiogramMatch[1]), audioStore.read(audiogramMatch[1])]);
        if (value.expectedRevision !== draft.revision) throw new Error("save the current draft before creating the audiogram");
        const audiogram = await audiogramStore.queue({ draft, audio });
        await createNotification(notificationsRoot, { level: "info", event: "audiogram-started", articleId: draft.articleId, message: "Creando el video completo para YouTube automáticamente.", replacePending: true });
        return json(response, 202, { audiogram });
      }
      if (audiogramMatch && request.method === "GET" && !audiogramMatch[2]) {
        await audiogramStore.reconcile({ onComplete: audiogramCompleted, onFailure: audiogramFailed });
        const [audiogram, draft, audio] = await Promise.all([
          readOptionalState(() => audiogramStore.read(audiogramMatch[1])),
          draftStore.read(audiogramMatch[1]),
          readOptionalState(() => audioStore.read(audiogramMatch[1])),
        ]);
        return json(response, 200, { audiogram: audiogramWithFreshness(audiogram, draft, audio) });
      }
      if (audiogramMatch && request.method === "GET" && audiogramMatch[2] === "video") {
        const state = await audiogramStore.read(audiogramMatch[1]);
        const body = await readFile(audiogramStore.file(state));
        const range = audioByteRange(request.headers.range, body.length);
        const payload = range ? body.subarray(range.start, range.end + 1) : body;
        response.writeHead(range ? 206 : 200, {
          "Content-Type": "video/mp4", "Content-Length": payload.length, "Accept-Ranges": "bytes",
          ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${body.length}` } : {}),
          ...(url.searchParams.get("download") === "1" ? { "Content-Disposition": `attachment; filename="fanaticosos-${state.articleId}.mp4"` } : {}),
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        });
        return response.end(payload);
      }
      const releaseMatch = RELEASE_PATH.exec(url.pathname);
      if (releaseMatch && request.method === "POST") {
        const value = await requestJson(request);
        const [draft, translation, audio, previousRelease, previousDeployment] = await Promise.all([
          draftStore.read(releaseMatch[1]), translationStore.read(releaseMatch[1]), audioStore.read(releaseMatch[1]),
          readOptionalState(() => releaseStore.read(releaseMatch[1])),
          readOptionalState(() => deploymentStore.read(releaseMatch[1])),
        ]);
        if (value.expectedRevision !== draft.revision) throw new Error("save the current draft before preparing publication");
        const requests = ttsRequestsForDraft(draft, translation);
        if (!releaseArtifactsEligible({
          draft, audio, requests, release: previousRelease, deployment: previousDeployment,
          currentPolicyRevision: await currentTtsPolicyRevision(),
        })) throw new Error("current bilingual audio is required before preparing publication");
        const settings = await musicStore.settings();
        const release = await releaseStore.queue({ draft, translation, audio, settings, publishedAt: previousDeployment?.receipt?.validatedAt });
        await createNotification(notificationsRoot, { level: "info", event: "release-started", articleId: draft.articleId, message: `Preparación privada iniciada: ${draft.title}` });
        return json(response, 202, { release });
      }
      if (releaseMatch && request.method === "GET") {
        await releaseStore.reconcile({ onComplete: releaseCompleted, onFailure: releaseFailed });
        const [release, audio, draft] = await Promise.all([
          readOptionalState(() => releaseStore.read(releaseMatch[1])),
          readOptionalState(() => audioStore.read(releaseMatch[1])),
          draftStore.read(releaseMatch[1]),
        ]);
        // Until now this check ran only when the owner pressed Publish, so the
        // page kept the button lit over a preview that could not be published
        // and said so afterwards. On 2026-12-22 one corrected word in the
        // English description dead-ended the publication that way: the only
        // place to fix the English is the place that invalidates the preview.
        // Reporting the drift here lets the page refuse up front and offer the
        // one action that clears it.
        const translation = await readOptionalState(() => translationStore.read(releaseMatch[1]));
        const drift = release?.status === "completed" && translation?.status === "completed"
          ? proseDrift(release.manifest?.prose, articleProseDigest({ draft, translation }))
          : null;
        return json(response, 200, { release: releaseWithFreshness(release, audio, draft), drift });
      }
      const publishMatch = PUBLISH_PATH.exec(url.pathname);
      if (publishMatch && request.method === "POST") {
        await musicStore.publication();
        const value = await requestJson(request); const [draft, release, audio, translation] = await Promise.all([draftStore.read(publishMatch[1]), releaseStore.read(publishMatch[1]), audioStore.read(publishMatch[1]), translationStore.read(publishMatch[1])]);
        if (value.expectedRevision !== draft.revision || release.status !== "completed" || release.draftRevision !== draft.revision) throw new Error("La vista previa actual debe validarse antes de publicar.");
        if (release.manifest?.assets?.esAudio?.sha256 !== audio.jobs?.es?.result?.sha256 || release.manifest?.assets?.enAudio?.sha256 !== audio.jobs?.en?.result?.sha256) throw new Error("Uno de los audios cambió; vuelve a crear la vista previa antes de publicar.");
        const drift = proseDrift(release.manifest?.prose, articleProseDigest({ draft, translation }));
        if (drift) throw new Error(drift);
        const problems = publicationProblems({ draft, translation });
        if (problems) throw new Error(problems);
        const deployment = await deploymentStore.queue({ articleId: draft.articleId, draftRevision: draft.revision, releaseJobId: release.jobId });
        await createNotification(notificationsRoot, { level: "info", event: "deployment-started", articleId: draft.articleId, message: `Publicación iniciada: ${draft.title}` }); return json(response, 202, { deployment });
      }
      if (publishMatch && request.method === "GET") {
        const state = await readOptionalState(() => deploymentStore.read(publishMatch[1]));
        const deployment = state ? await deploymentStore.reconcile(publishMatch[1]) : null;
        const published = await readOptionalState(() => deploymentStore.published(publishMatch[1]));
        return json(response, 200, { deployment, published });
      }
      const uploadMatch = /^\/uploads\/([^/]+)$/.exec(url.pathname);
      if (uploadMatch && request.method === "GET") {
        const contentType = contentTypeForName(uploadMatch[1]);
        if (!contentType) return json(response, 404, { error: "not found" });
        const body = await readFile(join(uploadsRoot, uploadMatch[1]));
        response.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": body.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        return response.end(body);
      }
      const match = UUID_PATH.exec(url.pathname);
      if (match && request.method === "GET") {
        return json(response, 200, { draft: await draftStore.read(match[1]) });
      }
      if (match && request.method === "PUT") {
        const value = await requestJson(request);
        if (!Number.isInteger(value.expectedRevision)) throw new Error("expectedRevision is required");
        const draft = await draftStore.update(
          match[1],
          value.expectedRevision,
          value.draft,
        );
        await artifactRebaser(draft);
        return json(response, 200, { draft });
      }
      return json(response, 404, { error: "not found" });
    } catch (error) {
      const message = error?.message ?? "Request failed.";
      const notFound = error?.code === "ENOENT";
      const status = notFound ? 404 : /another browser session/.test(message) ? 409 : 400;
      return json(response, status, { error: notFound ? "Resource not found." : message });
    }
  });
  server.reconcilePublisherJobs = reconcilePublisherJobs;
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.PUBLISHER_HOST ?? "127.0.0.1";
  const port = Number(process.env.PUBLISHER_PORT ?? "4310");
  const draftsRoot = process.env.PUBLISHER_DRAFTS_ROOT ?? join(HERE, ".local-drafts");
  const uploadsRoot = process.env.PUBLISHER_UPLOADS_ROOT ?? join(HERE, ".local-uploads");
  const notificationsRoot = process.env.PUBLISHER_NOTIFICATIONS_ROOT ?? join(HERE, ".local-notifications");
  const queueRoot = process.env.PUBLISHER_QUEUE_ROOT ?? join(HERE, ".local-queue");
  const statesRoot = process.env.PUBLISHER_STATES_ROOT ?? join(HERE, ".local-states");
  const jobsRoot = process.env.PUBLISHER_JOBS_ROOT ?? join(HERE, ".local-jobs");
  const releasesRoot = process.env.PUBLISHER_RELEASES_ROOT ?? join(HERE, ".local-releases");
  const siteSettingsPath = process.env.PUBLISHER_SITE_SETTINGS_PATH ?? join(HERE, ".local-site-settings.json");
  const databasePath = process.env.PUBLISHER_DATABASE_PATH;
  const database = databasePath ? await openDatabase(databasePath) : null;
  const draftStore = database ? databaseDraftStore(database) : filesystemDraftStore(draftsRoot);
  const translationArtifactsRoot = process.env.PUBLISHER_TRANSLATION_ARTIFACTS_ROOT ?? join(dirname(draftsRoot), "artifacts", "translations");
  const translationStore = database
    ? databaseTranslationStore({ database, queueRoot, jobsRoot, artifactsRoot: translationArtifactsRoot })
    : filesystemTranslationStore({ queueRoot, statesRoot, jobsRoot });
  const audioArtifactsRoot = process.env.PUBLISHER_AUDIO_ARTIFACTS_ROOT ?? join(dirname(draftsRoot), "artifacts", "audio");
  const audioStore = database
    ? databaseAudioStore({ database, queueRoot, jobsRoot, artifactsRoot: audioArtifactsRoot })
    : filesystemAudioStore({ queueRoot, statesRoot, jobsRoot });
  const releaseStore = database
    ? databaseReleaseStore({ database, queueRoot, releasesRoot, uploadsRoot,
      imagesRoot: process.env.PUBLISHER_IMAGE_ARTIFACTS_ROOT ?? join(dirname(draftsRoot), "artifacts", "images"),
      repository: join(HERE, "..") })
    : filesystemReleaseStore({ queueRoot, statesRoot, releasesRoot });
  const deploymentStore = database
    ? databaseDeploymentStore({ database, queueRoot, releasesRoot })
    : filesystemDeploymentStore({ queueRoot, statesRoot, releasesRoot });
  const audiogramStore = database ? databaseAudiogramStore({ database, queueRoot, jobsRoot,
    artifactsRoot: process.env.PUBLISHER_AUDIOGRAM_ARTIFACTS_ROOT ?? join(dirname(draftsRoot), "artifacts", "audiograms") })
    : filesystemAudiogramStore({ queueRoot, statesRoot, jobsRoot });
  const musicStore = database ? databaseMusicStore({ database, queueRoot, releasesRoot, resolver: resolveWeeklySong })
    : filesystemMusicStore({ settingsPath: siteSettingsPath, fallbackPath: DEFAULT_SITE_SETTINGS, queueRoot, statesRoot, releasesRoot, resolver: resolveWeeklySong });
  const artifactRebaser = database ? async () => ({ translation: false, audio: false }) : undefined;
  const options = { draftsRoot, draftStore, uploadsRoot, notificationsRoot, queueRoot, statesRoot, jobsRoot, translationStore, audioStore, releaseStore, deploymentStore, audiogramStore, musicStore, artifactRebaser, releasesRoot, siteSettingsPath };
  const server = createPublisherServer(options);
  if (database) server.once("close", () => closeDatabase(database));
  const reconcile = () => server.reconcilePublisherJobs().catch((error) => console.error("publisher reconciliation failed", error));
  setInterval(reconcile, 10_000).unref();
  reconcile();
  server.listen(port, host, () => {
    console.log(`Fanaticosos publisher listening on http://${host}:${port}`);
  });
}
