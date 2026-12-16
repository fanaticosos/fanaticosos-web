import { createHash } from "node:crypto";
import { extname } from "node:path";
import yaml from "js-yaml";
import { normalizeArticleMarkdown } from "./article-markdown.mjs";
import { translationAcceptedForDraft } from "./translation-jobs.mjs";

// The prose a release will serve, as a pair of checksums. A release records
// this when it is built and publication recomputes it from the draft and the
// translation held right then: if either side moved, the two disagree and the
// release is refused instead of shipping text nobody has seen.
//
// It covers only what readers get. Nothing that moves on its own goes in —
// no publication date, no build metadata, no audio — so recomputing it later
// gives the same answer whenever the underlying prose is the same.
export function articleProseDigest({ draft, translation }) {
  const body = (value) => normalizeArticleMarkdown(value ?? "").trim();
  const sha256 = (value) => createHash("sha256").update(value).digest("hex");
  return {
    es: sha256(JSON.stringify({ title: draft.title, description: draft.description, body: body(draft.body) })),
    en: sha256(JSON.stringify({
      title: translation.result?.title, description: translation.result?.description,
      body: body(translation.result?.body),
    })),
  };
}

export function slugify(value) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function frontmatter(data) {
  return `---\n${yaml.dump(data, { lineWidth: -1, noRefs: true, sortKeys: false }).trimEnd()}\n---\n`;
}

export function serializeArticlePair({ draft, translation, audio, settings, publishedAt }) {
  if (translation.status !== "completed" || audio.status !== "completed") throw new Error("release requires accepted translation and audio");
  if (!translationAcceptedForDraft(translation, draft)) throw new Error("release translation is stale");
  if (!translation.provenance || !translation.sourceRevision) throw new Error("translation provenance is incomplete");
  const categoryId = slugify(draft.category);
  const imageExtension = draft.featuredImage.path ? extname(draft.featuredImage.path).toLowerCase() : "";
  const imagePath = draft.featuredImage.path ? `/images/articles/${draft.articleId}${imageExtension}` : null;
  const shared = {
    articleId: draft.articleId,
    author: settings.author.name,
    publishedAt,
    status: "published",
    categoryId,
    tags: draft.tags,
    sourceRevision: translation.sourceRevision,
    ...(imagePath ? { featuredImage: {
      src: imagePath, alt: draft.featuredImage.alt || draft.title,
      ...((draft.featuredImage.caption || draft.featuredImage.credit) ? { credit: draft.featuredImage.caption || draft.featuredImage.credit } : {}),
    } } : {}),
  };
  const esAudio = audio.jobs.es.result;
  const enAudio = audio.jobs.en.result;
  const versionedAudioPath = (result) => {
    if (!/^[0-9a-f]{64}$/.test(result.sha256 ?? "")) throw new Error("release audio checksum is invalid");
    return `/audio/${result.file}?v=${result.sha256.slice(0, 16)}`;
  };
  const es = {
    ...shared, locale: "es", slug: slugify(draft.title), title: draft.title,
    description: draft.description, category: draft.category,
    audio: { path: versionedAudioPath(esAudio), durationSeconds: esAudio.durationSeconds, voice: esAudio.voice, engine: esAudio.engine, textHash: esAudio.textHash, generatedAt: esAudio.generatedAt },
  };
  const en = {
    ...shared, locale: "en", slug: slugify(translation.result.title), title: translation.result.title,
    description: translation.result.description, category: draft.category,
    ...(shared.featuredImage ? { featuredImage: {
      ...shared.featuredImage,
      alt: draft.featuredImage.alt || translation.result.title,
    } } : {}),
    translation: {
      sourceRevision: translation.sourceRevision,
      engine: translation.provenance.engine,
      model: translation.provenance.model,
      configurationVersion: String(translation.provenance.configurationVersion),
      glossaryVersion: String(translation.provenance.glossaryVersion),
      generatedAt: translation.provenance.generatedAt,
    },
    audio: { path: versionedAudioPath(enAudio), durationSeconds: enAudio.durationSeconds, voice: enAudio.voice, engine: enAudio.engine, textHash: enAudio.textHash, generatedAt: enAudio.generatedAt },
  };
  return {
    files: {
      [`src/content/articles/es/${draft.articleId}.md`]: `${frontmatter(es)}\n${normalizeArticleMarkdown(draft.body).trim()}\n`,
      [`src/content/articles/en/${draft.articleId}.md`]: `${frontmatter(en)}\n${normalizeArticleMarkdown(translation.result.body).trim()}\n`,
    },
    assets: {
      esAudio: { sourceJobId: audio.jobs.es.jobId, ...(audio.jobs.es.artifact?.path ? { sourcePath: audio.jobs.es.artifact.path } : {}), file: esAudio.file, publicPath: `public/audio/${esAudio.file}` },
      enAudio: { sourceJobId: audio.jobs.en.jobId, ...(audio.jobs.en.artifact?.path ? { sourcePath: audio.jobs.en.artifact.path } : {}), file: enAudio.file, publicPath: `public/audio/${enAudio.file}` },
      ...(imagePath ? { image: { sourcePath: draft.featuredImage.path, publicPath: `public${imagePath}` } } : {}),
    },
  };
}
