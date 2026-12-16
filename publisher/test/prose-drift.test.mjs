import assert from "node:assert/strict";
import test from "node:test";

import { articleProseDigest } from "../lib/release.mjs";
import { proseDrift } from "../server.mjs";

const DRAFT = { title: "Bears 29-23 Dolphins", description: "Chicago sobrevive en Miami.", body: "# Supervivencia\n\nChicago venció 29-23.\n" };
const TRANSLATION = { result: { title: "Bears 29-23 Dolphins", description: "Chicago survives in Miami.", body: "# Survival\n\nChicago won 29-23.\n" } };

test("a release whose prose still matches the draft and translation publishes", () => {
  const recorded = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  assert.equal(proseDrift(recorded, articleProseDigest({ draft: DRAFT, translation: TRANSLATION })), null);
});

test("the digest ignores everything that moves on its own", () => {
  // Same prose reached through a different publication date, audio or build
  // must hash the same, or every release would be refused.
  const first = articleProseDigest({ draft: { ...DRAFT }, translation: { ...TRANSLATION, sourceRevision: "a".repeat(64), provenance: { generatedAt: "2026-12-16T10:00:00Z" } } });
  const second = articleProseDigest({ draft: { ...DRAFT }, translation: { ...TRANSLATION, sourceRevision: "b".repeat(64), provenance: { generatedAt: "2026-12-16T18:00:00Z" } } });
  assert.deepEqual(first, second);
});

test("English that changed after the preview was built is refused", () => {
  // This is the morning of 2026-12-16: the release carried an older English
  // body, the revision numbers matched, both audio checksums matched, and the
  // text went live without anyone seeing it.
  const recorded = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  const corrected = { result: { ...TRANSLATION.result, body: "# Survival\n\nChicago won 29-23 in Miami.\n" } };
  const drift = proseDrift(recorded, articleProseDigest({ draft: DRAFT, translation: corrected }));
  assert.match(drift, /inglés/);
  assert.doesNotMatch(drift, /español/);
});

test("Spanish that changed after the preview was built is refused", () => {
  const recorded = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  const edited = { ...DRAFT, body: "# Supervivencia\n\nChicago venció 29-23 en Miami.\n" };
  const drift = proseDrift(recorded, articleProseDigest({ draft: edited, translation: TRANSLATION }));
  assert.match(drift, /español/);
  assert.doesNotMatch(drift, /inglés/);
});

test("a title or description changed on its own is caught too", () => {
  const recorded = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  for (const [label, draft, translation] of [
    ["título español", { ...DRAFT, title: "Otro título" }, TRANSLATION],
    ["resumen inglés", DRAFT, { result: { ...TRANSLATION.result, description: "Another summary." } }],
  ]) {
    assert.notEqual(proseDrift(recorded, articleProseDigest({ draft, translation })), null, `${label} debe detectarse`);
  }
});

test("both sides stale are named together", () => {
  const recorded = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  const drift = proseDrift(recorded, articleProseDigest({
    draft: { ...DRAFT, body: "otro cuerpo" },
    translation: { result: { ...TRANSLATION.result, body: "another body" } },
  }));
  assert.match(drift, /español y inglés/);
});

test("a release built before the digest existed is refused, not trusted", () => {
  const current = articleProseDigest({ draft: DRAFT, translation: TRANSLATION });
  for (const recorded of [undefined, null, {}, { es: "a".repeat(64) }, { en: "b".repeat(64) }]) {
    assert.match(proseDrift(recorded, current), /vuelve a crearla antes de publicar/);
  }
});
