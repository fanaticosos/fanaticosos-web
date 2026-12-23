import assert from "node:assert/strict";
import test from "node:test";

import { proofText } from "../lib/release-proof.mjs";

// The words the live article page has to show for itself.
//
// Production validation checks the two article routes for a successful,
// non-empty response and nothing else: Cloudflare may transform HTML at the
// edge, so a checksum would be wrong, and the comment in the deploy script
// says as much. The consequence is that a stale page answering 200 at the same
// URL passes validation, and the only thing standing between that and a
// publication the owner believes is the owner opening the site and reading it.
// Each route now carries a run of its own description for validation to look
// for, and these are the rules that run has to obey.

test("the proof is a run of the article's own words, long enough to mean something", () => {
  const description = "Crónica del Bears vs. Jets de la Semana 4 de la NFL 2026: Chicago dominó la posesión y cerró el triunfo.";
  const proof = proofText(description);
  assert.ok(proof.length >= 24, "too short a run would match pages that are not this article");
  assert.ok(description.includes(proof), "the proof must be the article's own text, not a rewording of it");
});

test("nothing that HTML would escape ever reaches the manifest", () => {
  // The owner's titles have carried stray quotation marks, and an ampersand or
  // an angle bracket comes back down the wire as an entity. A proof containing
  // one would never be found in the served page, and the publication would be
  // rolled back for a difference that is not a difference.
  const proof = proofText('Bears 23-12 Jets: la "asfixia" histórica en Soldier Field & la defensa');
  assert.ok(proof.length >= 24);
  for (const character of ["&", "<", ">", '"', "'", "`"]) {
    assert.ok(!proof.includes(character), `the proof must not contain ${character}`);
  }
});

test("a description too short to prove anything yields no expectation at all", () => {
  // Then the route carries nothing and validation stays exactly as permissive
  // as it is today. This may make a publication prove more; it may never make
  // one fail for less.
  assert.equal(proofText("Bears ganan"), "");
  assert.equal(proofText(""), "");
  assert.equal(proofText(undefined), "");
  assert.equal(proofText({ description: "no soy texto" }), "");
});

test("whitespace is collapsed, because the page will not carry the writer's line breaks", () => {
  const proof = proofText("Crónica del partido\n\n   contra los Jets de Nueva York en Soldier Field");
  assert.ok(!/\s\s/.test(proof), "a run with doubled spaces would not be found in the served HTML");
  assert.ok(!proof.includes("\n"));
});
