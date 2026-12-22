import assert from "node:assert/strict";
import test from "node:test";

import { activeStep, emptyStepNote, publicationBlocker, reachableSteps, audioActionLabel, canStartTranslation, deploymentStateForRevision, dockControlState, publishSteps, publicationTruth, publicationTruthMessage, translationProgressLine } from "../public/workflow-state.js";

test("audio buttons say generate until that language has an accepted audio", () => {
  assert.equal(audioActionLabel("es", false), "Generar audio en español");
  assert.equal(audioActionLabel("en", false), "Generar audio en inglés");
  assert.equal(audioActionLabel("es", true), "Volver a generar audio en español");
  assert.equal(audioActionLabel("en", true), "Volver a generar audio en inglés");
});

test("saved Spanish draft can start translation before either audio job exists", () => {
  const draft = { articleId: "draft", revision: 2, narrationEs: "Guion narrable" };
  assert.equal(canStartTranslation({ draft, translation: null }), true);
  assert.equal(canStartTranslation({ draft, translation: null, unsavedChanges: true }), false);
  assert.equal(canStartTranslation({ draft: null, translation: null }), false);
  assert.equal(canStartTranslation({ draft, translation: { status: "queued" } }), false);
});

test("only a deployment for the open draft revision is shown as published", () => {
  assert.equal(deploymentStateForRevision(null, 4), "none");
  assert.equal(deploymentStateForRevision({ status: "completed", draftRevision: 3 }, 4), "outdated");
  assert.equal(deploymentStateForRevision({ status: "completed", draftRevision: 4 }, 4), "published");
  assert.equal(deploymentStateForRevision({ status: "running", draftRevision: 4 }, 4), "publishing");
  assert.equal(deploymentStateForRevision({ status: "failed", draftRevision: 4 }, 4), "failed");
});

test("the publication truth names the live revision against the saved one", () => {
  const completed = (revision) => ({ status: "completed", draftRevision: revision });

  assert.deepEqual(publicationTruth({ draft: { revision: 6 }, published: completed(6) }),
    { state: "current", savedRevision: 6, publishedRevision: 6 });

  // The case that cost a morning: the site serves an older revision and
  // nothing on screen said so.
  const behind = publicationTruth({ draft: { revision: 6 }, published: completed(4) });
  assert.deepEqual(behind, { state: "behind", savedRevision: 6, publishedRevision: 4 });
  assert.match(publicationTruthMessage(behind), /revisión 4;.*guardada la 6/);

  assert.deepEqual(publicationTruth({ draft: { revision: 2 }, published: completed(5) }),
    { state: "ahead", savedRevision: 2, publishedRevision: 5 });

  assert.deepEqual(publicationTruth({ draft: { revision: 1 }, published: null }),
    { state: "never-published", savedRevision: 1, publishedRevision: null });

  // A deployment that was only attempted never counts as published.
  for (const status of ["queued", "running", "failed"]) {
    assert.equal(publicationTruth({ draft: { revision: 3 }, published: { status, draftRevision: 3 } }).state,
      "never-published", `${status} must not read as published`);
  }

  assert.equal(publicationTruth({ draft: null, published: completed(4) }).state, "no-draft");
});

test("a running translation says which batch it is on", () => {
  const elapsed = () => "12m 30s";
  const running = (progress) => translationProgressLine({ status: "running", createdAt: "2026-12-21T10:00:00Z", progress }, { formatElapsed: elapsed });

  assert.match(running({ schemaVersion: 1, stage: "translating", totalBatches: 4, completedBatches: 0 }), /bloque 1 de 4/);
  assert.match(running({ schemaVersion: 1, stage: "translating", totalBatches: 4, completedBatches: 2 }), /bloque 3 de 4/);
  // The last batch must read as 4 of 4, never 5 of 4.
  assert.match(running({ schemaVersion: 1, stage: "translating", totalBatches: 4, completedBatches: 4 }), /bloque 4 de 4/);
  assert.match(running({ schemaVersion: 1, stage: "assembling", totalBatches: 4, completedBatches: 4 }), /Ensamblando/);

  // A job older than this code, or one whose progress file has not landed,
  // falls back to the clock instead of breaking.
  assert.match(running(undefined), /Traduciendo al inglés/);
  assert.match(running(undefined), /12m 30s/);
  assert.match(translationProgressLine({ status: "queued", createdAt: "x" }, { formatElapsed: elapsed }), /^En cola/);
  assert.doesNotMatch(translationProgressLine({ status: "running" }), /undefined/);
});

test("a finished step is a label, not a dead button", () => {
  // These two sat in the toolbar as greyed-out buttons. Grey reads as broken.
  assert.deepEqual(dockControlState({ label: "Traducción creada", disabled: true }), { kind: "done", label: "Traducción creada" });
  assert.deepEqual(dockControlState({ label: "Publicado", disabled: true }), { kind: "done", label: "Publicado" });

  // Work in flight is its own thing: neither done nor pressable.
  assert.equal(dockControlState({ label: "Publicando…", disabled: true }).kind, "working");

  // Blocked stays a button: it still invites the question why.
  assert.equal(dockControlState({ label: "Publicar", disabled: true }).kind, "blocked");
  assert.equal(dockControlState({ label: "Publicar", disabled: false }).kind, "action");
  assert.equal(dockControlState({ label: "Reintentar publicación", disabled: false }).kind, "action");

  // Done wins over disabled either way, and nothing throws on an empty label.
  assert.equal(dockControlState({ label: "Publicado", disabled: false }).kind, "done");
  assert.equal(dockControlState({}).kind, "blocked");
});

test("the step bar says where you are, and only one step is now", () => {
  const kinds = (input) => Object.fromEntries(publishSteps(input).map((s) => [s.id, s.kind]));

  // Nothing yet: the first step is the one you are on, the rest wait.
  assert.deepEqual(kinds({}), { draft: "now", translation: "later", audio: "later", publish: "later" });

  // Saved: the front moves one along, never further.
  assert.deepEqual(kinds({ hasDraft: true }),
    { draft: "done", translation: "now", audio: "later", publish: "later" });

  // Work in flight is its own mark, and it still holds the front.
  assert.deepEqual(kinds({ hasDraft: true, translationStatus: "running" }),
    { draft: "done", translation: "working", audio: "later", publish: "later" });
  assert.deepEqual(kinds({ hasDraft: true, translationStatus: "failed" }),
    { draft: "done", translation: "failed", audio: "later", publish: "later" });

  // Published is done only when what is live is what is saved. Revision 2
  // saved over a published revision 1 puts you back on the last step.
  assert.equal(kinds({ hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 2, publishedRevision: 1 }).publish, "now");
  assert.equal(kinds({ hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 2, publishedRevision: 2 }).publish, "done");

  // Audio gone stale is not done, so the front comes back to it even though
  // a later step once finished.
  assert.deepEqual(kinds({ hasDraft: true, translationStatus: "completed", audioStatus: "stale", savedRevision: 2, publishedRevision: 2 }),
    { draft: "done", translation: "done", audio: "now", publish: "later" });

  // Exactly one step is ever the front.
  for (const input of [{}, { hasDraft: true }, { hasDraft: true, translationStatus: "completed" }]) {
    const fronts = publishSteps(input).filter((s) => ["now", "working", "failed"].includes(s.kind));
    assert.equal(fronts.length, 1);
  }
});

test("not knowing what is published is not the same as nothing being published", () => {
  const draft = { revision: 6 };
  const live = { status: "completed", draftRevision: 6 };

  // Before the server answers, the bar used to assert "Sin publicar" for an
  // article that was in fact live. It now says it is still asking.
  const checking = publicationTruth({ draft, published: null, known: false });
  assert.equal(checking.state, "checking");
  assert.equal(checking.publishedRevision, null);
  assert.equal(checking.savedRevision, 6);
  assert.match(publicationTruthMessage(checking), /Comprobando/);

  // Once it answers, nothing changed about the old behaviour.
  assert.equal(publicationTruth({ draft, published: null, known: true }).state, "never-published");
  assert.equal(publicationTruth({ draft, published: live, known: true }).state, "current");
  // Callers that pass no flag keep the old meaning.
  assert.equal(publicationTruth({ draft, published: live }).state, "current");
  // No draft still wins over everything.
  assert.equal(publicationTruth({ draft: null, known: false }).state, "no-draft");
});

test("the last step waits for the answer instead of claiming work is left", () => {
  const done = { hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 6 };
  const kind = (input) => publishSteps(input).find((s) => s.id === "publish").kind;

  // Everything else finished and the answer still in flight: checking. It is a
  // question waiting for an answer, not work being done, so it is marked as
  // such and never takes attention from a step that needs doing.
  assert.equal(kind({ ...done, publishedRevision: null, publicationKnown: false }), "checking");
  // The answer arrives: revision 6 is live, so the step is done.
  assert.equal(kind({ ...done, publishedRevision: 6 }), "done");
  // The answer arrives and nothing is live: there really is work left.
  assert.equal(kind({ ...done, publishedRevision: null }), "now");
  // Not knowing never turns an already-done step into a question.
  assert.equal(kind({ ...done, publishedRevision: 6, publicationKnown: false }), "done");
});

test("one step on screen, and only the ones reached can be revisited", () => {
  const steps = (input) => publishSteps(input);
  const start = steps({});
  const saved = steps({ hasDraft: true });
  const translated = steps({ hasDraft: true, translationStatus: "completed" });

  // Nothing done yet: only the first step exists to look at.
  assert.deepEqual(reachableSteps(start), ["draft"]);
  assert.equal(activeStep(start, null), "draft");

  // A finished step stays open behind you; the one after it is as far as you go.
  assert.deepEqual(reachableSteps(saved), ["draft", "translation"]);
  assert.deepEqual(reachableSteps(translated), ["draft", "translation", "audio"]);

  // Default is where the work actually is, not where you last were.
  assert.equal(activeStep(saved, null), "translation");
  assert.equal(activeStep(translated, null), "audio");

  // Looking back at a finished step holds.
  assert.equal(activeStep(translated, "draft"), "draft");

  // A choice the work has moved past is dropped rather than stranding the
  // page: asking for audio before the translation exists lands on the front.
  assert.equal(activeStep(saved, "audio"), "translation");
  assert.equal(activeStep(start, "publish"), "draft");

  // Everything done: the last step is the front, and all of them are open.
  const done = steps({ hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 2, publishedRevision: 2 });
  assert.deepEqual(reachableSteps(done), ["draft", "translation", "audio", "publish"]);
  assert.equal(activeStep(done, null), "publish");

  // An unknown choice is ignored, never shown.
  assert.equal(activeStep(saved, "inventado"), "translation");
  assert.equal(activeStep([], null), null);
});

test("a step with nothing on screen says which kind of nothing it is", () => {
  // Quiet, not broken: the English review disappears once the translation is
  // accepted, and with one step per screen that left an empty page.
  assert.match(emptyStepNote("translation", "done"), /hecha y aceptada/);
  assert.match(emptyStepNote("audio", "done"), /audios están hechos/);
  assert.match(emptyStepNote("publish", "done"), /Publicado y verificado/);

  // Not reached beats done: a later step says so whatever its id.
  assert.match(emptyStepNote("audio", "later"), /todavía no se puede hacer/);
  assert.match(emptyStepNote("publish", "later"), /todavía no se puede hacer/);

  assert.match(emptyStepNote("translation", "working"), /En curso/);
  assert.match(emptyStepNote("translation", "failed"), /Falló/);

  // An id nobody planned for still gets a sentence, never an empty panel.
  for (const kind of ["done", "later", "working", "failed", "now"]) {
    assert.ok(emptyStepNote("inventado", kind).length > 0);
  }
});

test("a preview that cannot be published says so, with the button that fixes it", () => {
  const drift = "El texto en inglés cambió después de crear esta vista previa; vuelve a crearla antes de publicar.";

  // The case that dead-ended the publication: one corrected English word.
  const blocker = publicationBlocker({ releaseStatus: "completed", drift });
  assert.equal(blocker.message, drift);
  assert.equal(blocker.action, "rebuild-release");
  assert.match(blocker.actionLabel, /Rehacer/);

  // Nothing wrong, nothing shown.
  assert.equal(publicationBlocker({ releaseStatus: "completed", drift: null }), null);

  // A preview still being built is not a blocker: it is just not ready, and
  // offering to rebuild it would restart work already running.
  assert.equal(publicationBlocker({ releaseStatus: "running", drift }), null);
  assert.equal(publicationBlocker({ releaseStatus: "queued", drift }), null);
  assert.equal(publicationBlocker({ releaseStatus: "failed", drift }), null);
  assert.equal(publicationBlocker({}), null);
});

test("the page follows the work instead of staying where you last looked", () => {
  // Pressing Publish while back on the English step left the page on English
  // for the whole publication: the choice held as long as it was reachable.
  const publishing = publishSteps({ hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 1 })
    .map((s) => (s.id === "publish" ? { ...s, kind: "working" } : s));
  assert.equal(activeStep(publishing, "translation"), "publish");
  assert.equal(activeStep(publishing, "draft"), "publish");

  // A failed step pulls attention the same way: that is where the detail is.
  const failed = publishSteps({ hasDraft: true, translationStatus: "failed" });
  assert.equal(activeStep(failed, "draft"), "translation");

  // Standing on the busy step already: nothing jumps.
  assert.equal(activeStep(publishing, "publish"), "publish");

  // With nothing in flight, looking back still holds, so a poll every few
  // seconds does not drag you off the step you opened.
  const idle = publishSteps({ hasDraft: true, translationStatus: "completed" });
  assert.equal(activeStep(idle, "draft"), "draft");
  assert.equal(activeStep(idle, "translation"), "translation");
});

test("an unanswered question never masquerades as work in progress", () => {
  const done = { hasDraft: true, translationStatus: "completed", audioStatus: "completed", savedRevision: 2 };
  const kind = (input) => publishSteps(input).find((s) => s.id === "publish").kind;

  // Saving reset what the page knew and never asked again, so the last step
  // pulsed for ever and pulled the page onto itself.
  assert.equal(kind({ ...done, publishedRevision: null, publicationKnown: false }), "checking");
  assert.equal(kind({ ...done, publishedRevision: null }), "now");
  assert.equal(kind({ ...done, publishedRevision: 2 }), "done");

  // The step that needs doing keeps the attention while the answer is pending.
  const audioPending = publishSteps({ hasDraft: true, translationStatus: "completed", audioStatus: "stale", savedRevision: 2, publicationKnown: false });
  assert.equal(activeStep(audioPending, null), "audio");
  assert.equal(activeStep(audioPending, "translation"), "translation");

  // Real work still wins.
  const translating = publishSteps({ hasDraft: true, translationStatus: "running", publicationKnown: false });
  assert.equal(activeStep(translating, "draft"), "translation");

  assert.match(emptyStepNote("publish", "checking"), /Comprobando/);
});
