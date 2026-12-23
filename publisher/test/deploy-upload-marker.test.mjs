import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// What the deploy does when it finds an upload marker from a dead attempt.
//
// Uploading to Cloudflare leaves a private marker file beside the release
// while it runs. If the upload dies halfway — the machine reboots, the
// network drops, the process is killed — that marker survives it. The script
// has three branches for what to do with what it finds, and one of them
// decides that the release is already uploaded and skips straight to
// validating it. That decision is made by reading a note left by a process
// that died, and nothing has ever tested it: the script refuses to run
// anywhere but papabear, as root, so CI could never reach it. This is the gap
// the handoff recorded as 14.2, and it is the same blind spot that let a
// collapsed tab roll a publication back earlier today.
//
// So the block is lifted out of the real file and run here against markers
// built by hand. If someone changes those branches, these fail.

const script = readFileSync(fileURLToPath(new URL("../../scripts/deployment/deploy_cloudflare_production.sh", import.meta.url)), "utf8");

const BLOCK = /if \[\[ \$\{#temporary_logs\[@\]\} == 1 \]\]; then[\s\S]*?\nfi\n/;

const CURRENT = "https://aaaaaaaa.fanaticosos-web.pages.dev";
const PREVIOUS = "https://bbbbbbbb.fanaticosos-web.pages.dev";
const STRANGER = "https://cccccccc.fanaticosos-web.pages.dev";

// Decide once, the way the script does, and report what it decided.
function decide(markers) {
  const match = script.match(BLOCK);
  assert.ok(match, "the deploy script no longer recovers from a leftover upload marker");
  const root = mkdtempSync(join(tmpdir(), "fanaticosos-marker-"));
  markers.forEach((contents, index) => {
    writeFileSync(join(root, `.cloudflare-production.log.${1000 + index}`), contents);
  });
  const program = [
    "set -u",
    `job_root=${JSON.stringify(root)}`,
    // deployment_state is what the Cloudflare API said: the current production
    // deployment first, then the one it would roll back to.
    `deployment_state=("current-id" ${JSON.stringify(CURRENT)} "" "previous-id" ${JSON.stringify(PREVIOUS)})`,
    "shopt -s nullglob",
    'temporary_logs=("$job_root"/.cloudflare-production.log.*)',
    "shopt -u nullglob",
    'deployment_url=""',
    'rollback_id="${deployment_state[0]}"',
    'rollback_url="${deployment_state[1]}"',
    "production_changed=false",
    match[0],
    // Labelled, because an empty value on its own line is impossible to read back.
    'printf "deployment_url=%s\\nrollback_url=%s\\nproduction_changed=%s\\ntemporary_log=%s\\n" "$deployment_url" "$rollback_url" "$production_changed" "$temporary_log"',
  ].join("\n");
  const output = execFileSync("bash", ["-c", program], { encoding: "utf8" });
  const field = (name) => output.match(new RegExp(`^${name}=(.*)$`, "m"))?.[1] ?? null;
  const [deploymentUrl, rollbackUrl, productionChanged, temporaryLog] =
    ["deployment_url", "rollback_url", "production_changed", "temporary_log"].map(field);
  return {
    deploymentUrl, rollbackUrl,
    productionChanged: productionChanged === "true",
    uploadsAgain: deploymentUrl === "",
    temporaryLog,
    archived: readdirSync(root).filter((name) => !name.startsWith(".")),
  };
}

test("with no marker at all it simply uploads", () => {
  const result = decide([]);
  assert.equal(result.uploadsAgain, true);
  assert.equal(result.productionChanged, false, "nothing has been changed in production yet");
    assert.match(result.temporaryLog, /\.cloudflare-production\.log\./);
});

test("a marker naming the deployment now in production means the upload finished", () => {
  // This is the branch that skips the upload entirely and goes straight to
  // validating. It is allowed to do that only because production itself is
  // already serving the deployment the marker names.
  const result = decide([`Uploading...\nDeployed to ${CURRENT}\n`]);
  assert.equal(result.uploadsAgain, false, "re-uploading a deployment that is already live wastes a publication");
  assert.equal(result.deploymentUrl, CURRENT);
  assert.equal(result.rollbackUrl, PREVIOUS, "the rollback target must be the one before it, not itself");
  assert.equal(result.productionChanged, true, "a signal now has something to roll back");
});

test("a marker naming the deployment that was rolled back to is uploaded again", () => {
  // A previous validation restored the old deployment, so the candidate the
  // marker names is no longer what production serves.
  const result = decide([`Deployed to ${PREVIOUS}\n`]);
  assert.equal(result.uploadsAgain, true, "production no longer serves that candidate, so it must go up again");
  assert.equal(result.archived.length, 1, "the old one is kept, not deleted");
  assert.match(result.temporaryLog, /\.cloudflare-production\.log\./, "and a fresh marker is named for the new upload");
  assert.match(result.archived[0], /rolled-back/);
});

test("a marker naming some older candidate is archived and the release goes up again", () => {
  const result = decide([`Deployed to ${STRANGER}\n`]);
  assert.equal(result.uploadsAgain, true);
  assert.match(result.archived[0], /interrupted/);
});

test("an upload killed before it printed anything is never mistaken for a finished one", () => {
  // The October shape: the marker exists because the upload started, and it
  // holds no deployment URL because the upload died first. Nothing in it says
  // the release reached Cloudflare, so the only safe reading is to upload
  // again — never to skip to validation.
  const result = decide(["Uploading 153 files...\n"]);
  assert.equal(result.uploadsAgain, true, "a dead upload must never be read as a finished one");
  assert.equal(result.productionChanged, false, "nothing was changed in production, so nothing is rolled back on a signal");
  assert.equal(result.archived.length, 1, "its diagnostics are kept");
});

test("several markers mean earlier recoveries were interrupted, and all are kept", () => {
  const result = decide([`Deployed to ${STRANGER}\n`, "Uploading...\n", `Deployed to ${PREVIOUS}\n`]);
  assert.equal(result.uploadsAgain, true);
  assert.equal(result.archived.length, 3, "every marker is archived, none is deleted");
  assert.match(result.temporaryLog, /\.cloudflare-production\.log\./, "and a fresh marker is named for the new upload");
});
