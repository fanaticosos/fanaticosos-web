import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

// How the deploy script reads each validation line, and why it is not `read`.
//
// The validator walks lines of "path<TAB>checksum<TAB>expected". On
// 2026-12-23 it read them with IFS=$'\t' read -r path checksum expected,
// which looks right and is not: tab is IFS *whitespace*, so a run of tabs
// collapses into one delimiter. On a line whose checksum is empty the two
// tabs became one, the expected text landed in checksum, and expected came
// out empty. The validator then compared the served page's sha256 against the
// article's own prose, failed forty times over two minutes, and rolled a good
// publication back.
//
// The weekly song's homepage line has the same shape — empty checksum, a
// stream URL to look for — so the same fault was waiting there.
//
// The script itself is not runnable here: its first two lines refuse to run
// anywhere but papabear, as root. So these tests lift the splitting out of
// the real file and run that, which means the file cannot quietly go back to
// `read` without this failing.

const script = readFileSync(fileURLToPath(new URL("../../scripts/deployment/deploy_cloudflare_production.sh", import.meta.url)), "utf8");

const SPLIT = /(\s*path="\$\{item%%\$'\\t'\*\}"\n[\s\S]*?expected="\$\{item_rest#\*\$'\\t'\}")/;

function split(line) {
  const match = script.match(SPLIT);
  assert.ok(match, "the deploy script no longer splits the three fields by parameter expansion");
  const program = `set -u\nitem=$1\n${match[1]}\nprintf '%s\\n%s\\n%s\\n' "$path" "$checksum" "$expected"\n`;
  const [path, checksum, expected] = execFileSync("bash", ["-c", program, "bash", line], { encoding: "utf8" }).split("\n");
  return { path, checksum, expected };
}

test("an article route carries its text when it has no checksum", () => {
  // The line that rolled the publication back.
  const text = "Caleb Williams lanzo para un record personal de 391 yardas, pero los Chicago Bears";
  const fields = split(`/blog/bears-28-34-bills/\t\t${text}`);
  assert.equal(fields.path, "/blog/bears-28-34-bills/");
  assert.equal(fields.checksum, "", "an empty checksum must stay empty, not swallow the text");
  assert.equal(fields.expected, text, "the whole text, spaces and all, must reach the comparison");
});

test("the weekly song's homepage line keeps its stream URL", () => {
  const url = "https://music.fanaticosos.com/share/s/abc123";
  const fields = split(`/\t\t${url}`);
  assert.equal(fields.path, "/");
  assert.equal(fields.checksum, "");
  assert.equal(fields.expected, url);
});

test("an audio asset keeps its checksum and expects no text", () => {
  const fields = split(`/audio/es.mp3\t${"a".repeat(64)}\t`);
  assert.equal(fields.path, "/audio/es.mp3");
  assert.equal(fields.checksum, "a".repeat(64), "a real checksum must still be compared byte for byte");
  assert.equal(fields.expected, "");
});

test("a required path with neither is left as permissive as it was", () => {
  const fields = split("/participa/\t\t");
  assert.equal(fields.path, "/participa/");
  assert.equal(fields.checksum, "");
  assert.equal(fields.expected, "");
});

test("the script does not read these fields with IFS, which would collapse the tabs", () => {
  assert.doesNotMatch(script, /IFS=\$'\\t' read -r path checksum expected/,
    "tab is IFS whitespace: `read` collapses two tabs into one and loses a field");
});
