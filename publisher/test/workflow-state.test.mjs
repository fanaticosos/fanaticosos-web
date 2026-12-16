import assert from "node:assert/strict";
import test from "node:test";

import { audioActionLabel, canStartTranslation, deploymentStateForRevision, publicationTruth, publicationTruthMessage } from "../public/workflow-state.js";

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
