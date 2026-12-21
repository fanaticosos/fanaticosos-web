// What has to be true of an article before it reaches readers.
//
// Every check here exists because the thing it looks for actually shipped.
// None of them is hypothetical, and none is a matter of taste: each one is a
// defect that was visible on fanaticosos.com and that nobody noticed until a
// reader could have.
//
// They are pure functions over the text, so they run in the publish gate and
// in tests without a server, a release or a browser.

const FRONTMATTER_KEYS = [
  "title", "description", "slug", "keywords_es", "keywords_en",
  "categoryId", "publishedAt", "sourceRevision", "author", "locale",
];

// 2026-12-16: an English page went live carrying a block of metadata typed
// into the body. It sat after the H1, so Markdown rendered the --- as a rule
// and the keys as a heading, and it read as part of the article. Curly quotes
// in it proved a person had typed it; nothing in the pipeline looked.
//
// Frontmatter lives above the body and is written by the release, never by
// hand inside it. A key at the start of a line in the body is that mistake.
export function strayMetadata(body) {
  const pattern = new RegExp(`^\\s*(${FRONTMATTER_KEYS.join("|")})\\s*:\\s*\\S`, "gim");
  const found = new Set();
  for (const match of String(body ?? "").matchAll(pattern)) found.add(match[1].toLowerCase());
  return [...found];
}

// The same morning also left a section printed twice. A whole paragraph
// repeated word for word is never deliberate in an article of this kind.
// Short lines repeat legitimately (a scoreline, a name, a stock phrase), so
// only substantial blocks count.
const MINIMUM_REPEATED_CHARACTERS = 120;

export function duplicateBlocks(body) {
  const blocks = String(body ?? "")
    .split(/\n{2,}/)
    .map((block) => block.trim().replace(/\s+/g, " "))
    .filter((block) => block.length >= MINIMUM_REPEATED_CHARACTERS);
  const seen = new Map();
  const repeated = [];
  for (const block of blocks) {
    const count = (seen.get(block) ?? 0) + 1;
    seen.set(block, count);
    if (count === 2) repeated.push(block.slice(0, 80));
  }
  return repeated;
}

// A heading repeated word for word is the same mistake with a lower bar: a
// duplicated section usually shows up as its heading twice.
export function duplicateHeadings(body) {
  const headings = [...String(body ?? "").matchAll(/^#{1,6}\s+(.+?)\s*$/gm)]
    .map((match) => match[1].trim().toLowerCase());
  const seen = new Map();
  const repeated = [];
  for (const heading of headings) {
    const count = (seen.get(heading) ?? 0) + 1;
    seen.set(heading, count);
    if (count === 2) repeated.push(heading);
  }
  return repeated;
}

// An image with no alternative text is unreadable to anyone using a screen
// reader.
//
// The featured image is deliberately NOT checked. release.mjs already falls
// back to the article title when the owner leaves alt empty, so it always
// ships with alternative text. Flagging it anyway would refuse every article
// in the publisher today, and a gate that refuses everything is a gate people
// learn to click past. Checked against the eight most recent drafts before
// this was written: all eight would have been refused for a problem that does
// not exist.
//
// Images written into the body have no such fallback, so those are real.
export function imagesWithoutAlternativeText(body) {
  const missing = [];
  for (const match of String(body ?? "").matchAll(/!\[([^\]]*)\]\(([^)\s]+)/g)) {
    if (!match[1].trim()) missing.push(match[2]);
  }
  return missing;
}

// Spanish and English must point at each other. A one-way pair tells search
// engines the languages are unrelated pages, which is how a translated
// article stops being found in its own language.
export function hreflangMismatch(spanish, english) {
  const problems = [];
  if (!spanish?.slug) problems.push("falta el slug en español");
  if (!english?.slug) problems.push("falta el slug en inglés");
  if (spanish?.slug && english?.slug && spanish.slug === english.slug) {
    problems.push("ambos idiomas comparten el mismo slug");
  }
  return problems;
}

// One verdict for the publish gate: either null, or the sentence the owner
// reads instead of publishing. It names what is wrong and where, because a
// refusal that does not say why trains people to click past it.
export function publicationProblems({ draft, translation }) {
  const problems = [];
  const sides = [
    ["español", draft?.body, draft?.title],
    ["inglés", translation?.result?.body, translation?.result?.title],
  ];

  for (const [language, body] of sides) {
    const stray = strayMetadata(body);
    if (stray.length) {
      problems.push(`El cuerpo en ${language} contiene metadatos sueltos (${stray.join(", ")}): se publicarían como texto del artículo.`);
    }
    const repeatedHeadings = duplicateHeadings(body);
    if (repeatedHeadings.length) {
      problems.push(`El cuerpo en ${language} repite el título de sección «${repeatedHeadings[0]}».`);
    }
    const repeated = duplicateBlocks(body);
    if (repeated.length) {
      problems.push(`El cuerpo en ${language} repite un párrafo entero: «${repeated[0]}…».`);
    }
  }

  const missingAlt = imagesWithoutAlternativeText(draft?.body);
  if (missingAlt.length) {
    problems.push(`Sin texto alternativo: ${missingAlt.join(", ")}.`);
  }

  return problems.length ? problems.join(" ") : null;
}
