export function deploymentStateForRevision(deployment, revision) {
  if (!deployment) return "none";
  if (deployment.draftRevision !== revision) return "outdated";
  if (deployment.status === "completed") return "published";
  if (["queued", "running"].includes(deployment.status)) return "publishing";
  if (deployment.status === "failed") return "failed";
  return "unknown";
}

// What the public site shows against what the editor holds. A file's existence
// never proves a workflow step completed, and neither does a deployment that
// was merely attempted: only a published one changes what readers see.
export function publicationTruth({ draft, published }) {
  if (!draft) return { state: "no-draft", savedRevision: null, publishedRevision: null };
  const savedRevision = draft.revision;
  if (!published || published.status !== "completed" || !published.draftRevision) {
    return { state: "never-published", savedRevision, publishedRevision: null };
  }
  const publishedRevision = published.draftRevision;
  if (publishedRevision === savedRevision) return { state: "current", savedRevision, publishedRevision };
  if (publishedRevision < savedRevision) return { state: "behind", savedRevision, publishedRevision };
  return { state: "ahead", savedRevision, publishedRevision };
}

export function publicationTruthMessage(truth) {
  if (truth.state === "behind") return `La web muestra la revisión ${truth.publishedRevision}; tú tienes guardada la ${truth.savedRevision}.`;
  if (truth.state === "ahead") return `La web muestra la revisión ${truth.publishedRevision}, posterior a la ${truth.savedRevision} que tienes abierta.`;
  if (truth.state === "never-published") return "Todavía no se ha publicado ninguna revisión de este artículo.";
  if (truth.state === "current") return "La web muestra exactamente lo que tienes guardado.";
  return "";
}

// What a running translation says about itself.
//
// Twenty minutes of a spinner and an elapsed clock cannot tell a slow job from
// a stuck one, which is the whole reason anyone pressed Retry on a job that
// was working. The worker reports batches; this turns them into a sentence.
//
// The job may be older than this code, or newer, so a missing progress block
// falls back to the clock rather than breaking.
export function translationProgressLine(translation, { formatElapsed } = {}) {
  const elapsed = formatElapsed ? formatElapsed(translation?.createdAt) : null;
  const suffix = elapsed ? ` · ${elapsed} transcurridos` : "";
  if (translation?.status === "queued") return `En cola${suffix}`;

  const progress = translation?.progress;
  if (progress?.stage === "assembling") return `Ensamblando la traducción${suffix}`;
  if (progress?.stage === "translating" && progress.totalBatches > 0) {
    const current = Math.min(progress.completedBatches + 1, progress.totalBatches);
    return `Traduciendo al inglés · bloque ${current} de ${progress.totalBatches}${suffix}`;
  }
  return `Traduciendo al inglés${suffix}`;
}

export function canStartTranslation({ draft, translation, unsavedChanges = false }) {
  return Boolean(draft) && !unsavedChanges && !translation;
}

export function audioActionLabel(locale, ready) {
  const language = locale === "es" ? "español" : "inglés";
  return `${ready ? "Volver a generar" : "Generar"} audio en ${language}`;
}
