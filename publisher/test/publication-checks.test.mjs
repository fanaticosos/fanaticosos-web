import assert from "node:assert/strict";
import test from "node:test";

import { duplicateBlocks, duplicateHeadings, hreflangMismatch, imagesWithoutAlternativeText, publicationProblems, strayMetadata } from "../lib/publication-checks.mjs";

// The exact block that reached fanaticosos.com on 2026-12-16, curly quotes
// and all. It sat after the H1, so Markdown rendered it as a rule and a
// heading and it read as part of the article.
const SHIPPED_METADATA = `# Bears 29-23 Dolphins

---
title: "Bears 29-23 Dolphins: Chicago sobrevive en Miami"
description: "Los Chicago Bears vencieron 29-23 a Miami."
slug: "bears-29-23-dolphins-caleb-williams-kyle-mccord-week-15-2026"
keywords_es: "Bears, Dolphins, Caleb Williams"
keywords_en: "Bears, Dolphins, Caleb Williams"
---

En la NFL no existen victorias baratas.
`;

test("the metadata block that shipped on 2026-12-16 is caught", () => {
  const found = strayMetadata(SHIPPED_METADATA);
  for (const key of ["title", "description", "slug", "keywords_es", "keywords_en"]) {
    assert.ok(found.includes(key), `${key} debe detectarse`);
  }
});

test("ordinary prose with a colon is not metadata", () => {
  // Refusing these would train the owner to click past the warning.
  const innocent = [
    "El marcador: 29-23. Chicago ganó en Miami.",
    "Williams terminó con 13 pases completos en 25 intentos.",
    "La pregunta es otra: ¿aguantará la protección en Buffalo?",
    "## Cinco posesiones, cinco anotaciones",
    "Un dato: el equipo lleva 10-0 fuera de la NFC Norte.",
  ];
  for (const line of innocent) assert.deepEqual(strayMetadata(line), [], line);
});

test("a repeated paragraph is caught and a repeated short line is not", () => {
  const long = "Los Bears salieron del Hard Rock Stadium con otra victoria, la octava consecutiva, y mantuvieron su paso perfecto de 10-0 contra rivales ajenos a la NFC Norte.";
  assert.equal(duplicateBlocks(`${long}\n\notra cosa\n\n${long}`).length, 1);
  // A scoreline or a name repeats legitimately.
  assert.deepEqual(duplicateBlocks("Bears 29-23 Dolphins\n\nalgo\n\nBears 29-23 Dolphins"), []);
});

test("a section heading printed twice is caught", () => {
  const body = "## Cinco posesiones\n\ntexto\n\n## Caleb produjo\n\nmás texto\n\n## Cinco posesiones\n\nfinal";
  assert.deepEqual(duplicateHeadings(body), ["cinco posesiones"]);
  assert.deepEqual(duplicateHeadings("## Una\n\n## Otra"), []);
});

test("body images without alternative text are named, and the featured image is left alone", () => {
  assert.deepEqual(imagesWithoutAlternativeText("![](/images/b.png)"), ["/images/b.png"]);
  assert.deepEqual(imagesWithoutAlternativeText("![Kyle Monangai](/images/b.png)"), []);
  // The featured image has a fallback in release.mjs, so an empty alt there is
  // not a defect. Checking it refused all eight drafts in the publisher.
  assert.equal(publicationProblems({
    draft: { title: "Bears 29-23", body: "texto normal del articulo", featuredImage: { path: "/uploads/a.jpg", alt: "" } },
    translation: { result: { title: "Bears 29-23", body: "ordinary article text" } },
  }), null);
});

test("the two languages must not share a slug", () => {
  assert.deepEqual(hreflangMismatch({ slug: "bears-29-23" }, { slug: "bears-29-23-en" }), []);
  assert.equal(hreflangMismatch({ slug: "x" }, { slug: "x" }).length, 1);
  assert.equal(hreflangMismatch({ slug: "x" }, {}).length, 1);
});

test("a clean article publishes", () => {
  assert.equal(publicationProblems({
    draft: { title: "Bears 29-23 Dolphins", body: "# Supervivencia\n\nChicago venció 29-23 a Miami en un partido cerrado.\n", featuredImage: {} },
    translation: { result: { title: "Bears 29-23 Dolphins", body: "# Survival\n\nChicago beat Miami 29-23 in a close game.\n" } },
  }), null);
});

test("the gate names the language and what is wrong", () => {
  const problems = publicationProblems({
    draft: { title: "T", body: "# Título\n\ntexto normal\n", featuredImage: {} },
    translation: { result: { title: "T", body: SHIPPED_METADATA } },
  });
  assert.match(problems, /inglés/);
  assert.match(problems, /metadatos sueltos/);
  assert.doesNotMatch(problems, /español/);
});
