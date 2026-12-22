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
export function publicationTruth({ draft, published, known = true }) {
  if (!draft) return { state: "no-draft", savedRevision: null, publishedRevision: null };
  const savedRevision = draft.revision;
  // Opening an article asked the server what was live, and until it answered
  // the bar said "Sin publicar" — a confident falsehood for an article that
  // is in fact live, shown for as long as the four requests ahead of it take.
  // Not knowing yet and knowing there is nothing are different things, and
  // the bar whose whole job is the truth has to tell them apart.
  if (!known) return { state: "checking", savedRevision, publishedRevision: null };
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
  if (truth.state === "checking") return "Comprobando qué hay publicado…";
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

// Where am I in the publication?
//
// The page is one long scroll in which every stage is on screen at once,
// including the ones that cannot be done yet, so nothing says which stage
// you are actually on. These four are the real stages, in order, and each
// one knows only one of five things about itself.
export const PUBLISH_STEPS = [
  { id: "draft", label: "Borrador" },
  { id: "translation", label: "Inglés" },
  { id: "audio", label: "Audio" },
  { id: "publish", label: "Publicado" },
];

function rawStep(status) {
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "queued" || status === "running") return "working";
  return "todo";
}

export function publishSteps({ hasDraft, translationStatus, audioStatus, publishedRevision, savedRevision, publicationKnown = true } = {}) {
  const raw = {
    draft: hasDraft ? "done" : "todo",
    translation: rawStep(translationStatus),
    audio: rawStep(audioStatus),
    // Published is only done when what is live is what is saved. Publishing
    // an older revision and calling the step finished is the lie the
    // publication bar was built to stop telling.
    publish: publishedRevision && publishedRevision === savedRevision ? "done" : "todo",
  };
  // While the answer is still in flight, the last step says it is checking
  // rather than claiming there is work left to do.
  if (!publicationKnown && raw.publish === "todo") raw.publish = "checking";
  // Nothing past the front reads as done, even when it once finished. With
  // the audio gone stale over a published revision 2, revision 2 really is
  // live — but there is still work to do before it is right, and a green
  // last step would say otherwise. What is live is stated separately, by
  // the publication bar above, so the two never have to say it twice.
  let passedTheFront = false;
  return PUBLISH_STEPS.map(({ id, label }) => {
    const kind = raw[id];
    if (passedTheFront) return { id, label, kind: "later" };
    if (kind === "done") return { id, label, kind };
    passedTheFront = true;
    return { id, label, kind: kind === "todo" ? "now" : kind };
  });
}

// A preview that cannot be published, and the one button that fixes it.
//
// Correcting the English is only possible in the panel that invalidates the
// preview, so the owner's single corrected word on 2026-12-22 dead-ended the
// publication: Publicar stayed lit, failed, and told him to go and rebuild a
// preview with no button in reach. The remedy has to sit in the message.
export function publicationBlocker({ releaseStatus, drift } = {}) {
  if (releaseStatus !== "completed") return null;
  if (!drift) return null;
  return { message: drift, action: "rebuild-release", actionLabel: "Rehacer la vista previa" };
}

// Which step is on screen.
//
// The page put every stage in one scroll, including the ones that cannot be
// done yet: an empty English panel above a disabled audio player above a
// publish button that does nothing. Reading it meant deciding, each time,
// which parts applied right now.
//
// Only one step is shown. The step the work is actually at is the default,
// and a finished step can be revisited. A step that has not been reached
// cannot: there is nothing in it to see.
export function reachableSteps(steps) {
  const reachable = [];
  for (const step of steps) {
    reachable.push(step.id);
    if (step.kind !== "done") break;
  }
  return reachable;
}

// What a step says when it has nothing on screen.
//
// A panel can be hidden for its own reasons: the English review disappears
// once the translation is accepted, the audiogram before there is audio. With
// one step per screen that leaves the step looking broken rather than quiet,
// so it says which it is.
export function emptyStepNote(stepId, kind) {
  if (kind === "later") return "Este paso todavía no se puede hacer.";
  const done = {
    translation: "La traducción está hecha y aceptada. No hay nada que revisar aquí.",
    audio: "Los audios están hechos. No hay nada que revisar aquí.",
    publish: "Publicado y verificado. No queda nada por hacer aquí.",
    draft: "El borrador está guardado.",
  };
  if (kind === "done") return done[stepId] ?? "Hecho. No hay nada que revisar aquí.";
  if (kind === "checking") return "Comprobando qué hay publicado…";
  if (kind === "working") return "En curso. Aparecerá aquí en cuanto termine.";
  if (kind === "failed") return "Falló. El detalle está en los avisos de arriba.";
  return "Nada que hacer aquí todavía.";
}

export function activeStep(steps, chosen) {
  const front = steps.find((step) => step.kind !== "done")?.id ?? steps[steps.length - 1]?.id ?? null;
  // Work in flight wins over where you were looking. Pressing Publish while
  // back on the English step left the page on English for the whole
  // publication, because a choice held as long as it stayed reachable — so
  // the page never followed the work forward once anything had been clicked.
  const busy = steps.find((step) => step.kind === "working" || step.kind === "failed");
  // "checking" is a question waiting for an answer, not work being done, so it
  // never takes attention from the step that actually needs doing.
  if (busy && busy.id !== chosen) return busy.id;
  // Otherwise a choice holds while it stays reachable, so looking back at a
  // finished step is not undone by every poll.
  if (chosen && reachableSteps(steps).includes(chosen)) return chosen;
  return front;
}

// A finished step is not a dead button.
//
// The toolbar used to say "Traducción creada" and "Publicado" on controls it
// had disabled. A grey button does not read as done, it reads as broken, and
// it sits in the same row as the controls that still do something — so the
// one row mixed navigation, actions and status, all looking alike.
//
// Done becomes a label. Blocked stays a button, because a button that is off
// still invites the question "why", and the answer belongs beside it.
const FINISHED_LABELS = ["Traducción creada", "Publicado"];

export function dockControlState({ label, disabled }) {
  const text = String(label ?? "").trim();
  // A control with nothing written on it invites no press. Defaulting an
  // unknown state to "action" would offer a button whose effect nobody can
  // read, which is how a toolbar ends up lying about what it does.
  if (!text) return { kind: "blocked", label: text };
  if (FINISHED_LABELS.includes(text)) return { kind: "done", label: text };
  if (text === "Publicando…") return { kind: "working", label: text };
  return { kind: disabled ? "blocked" : "action", label: text };
}

export function canStartTranslation({ draft, translation, unsavedChanges = false }) {
  return Boolean(draft) && !unsavedChanges && !translation;
}

export function audioActionLabel(locale, ready) {
  const language = locale === "es" ? "español" : "inglés";
  return `${ready ? "Volver a generar" : "Generar"} audio en ${language}`;
}
