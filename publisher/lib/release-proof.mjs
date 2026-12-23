// The words the live article page has to show for itself.
//
// Production validation checks the two article routes for a successful,
// non-empty response and nothing more: Cloudflare may transform HTML at the
// edge, so a checksum of the served page would be wrong, and the deploy
// script says so in its own comment. What that leaves unchecked is the one
// thing the owner checks by eye — that the page carries this revision's words.
// A stale page answering 200 at the same URL passes validation today.
//
// A run of the article's own description, proved against the page that was
// actually built, is what the manifest carries so validation can look for it.
export function proofText(value) {
  if (typeof value !== "string") return "";
  // Anything HTML has to escape comes back down the wire as an entity, so a
  // run containing one would never be found in the served page and would roll
  // a good publication back for a difference that is not a difference.
  for (const run of value.normalize("NFC").replace(/\s+/g, " ").split(/[&<>"'`]+/)) {
    const trimmed = run.trim();
    // Shorter than this matches pages that are not this article.
    if (trimmed.length >= 24) return trimmed.slice(0, 96).trim();
  }
  return "";
}
