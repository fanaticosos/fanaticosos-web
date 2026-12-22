import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const unit = await readFile(
  new URL("../../deploy/systemd/fanaticosos-publisher.service", import.meta.url),
  "utf8",
);

test("publisher binds only to the Papabear NetBird address", () => {
  assert.match(unit, /Environment=PUBLISHER_HOST=100\.121\.48\.92/);
  assert.doesNotMatch(unit, /PUBLISHER_HOST=0\.0\.0\.0/);
  assert.match(unit, /IPAddressAllow=100\.64\.0\.0\/10/);
  assert.match(unit, /IPAddressAllow=192\.168\.1\.10\/32/);
  assert.match(unit, /IPAddressDeny=any/);
});

test("publisher has a single private write boundary", () => {
  assert.match(unit, /ExecStart=\/opt\/nodejs\/current\/bin\/node/);
  assert.match(unit, /ProtectSystem=strict/);
  assert.match(unit, /ReadWritePaths=\/opt\/fanaticosos-blog\/publisher/);
  assert.match(unit, /\/opt\/fanaticosos-blog\/jobs/);
  assert.match(unit, /User=fanaticosos-blog/);
  assert.match(unit, /UMask=0077/);
});

test("publisher database and backups stay inside the private data boundary", () => {
  assert.match(unit, /Environment=PUBLISHER_DATABASE_PATH=\/opt\/fanaticosos-blog\/publisher\/database\/publisher\.sqlite/);
  assert.match(unit, /Environment=PUBLISHER_DATABASE_BACKUP_ROOT=\/opt\/fanaticosos-blog\/publisher\/backups\/database/);
  assert.match(unit, /Environment=PUBLISHER_TRANSLATION_ARTIFACTS_ROOT=\/opt\/fanaticosos-blog\/publisher\/artifacts\/translations/);
  assert.match(unit, /Environment=PUBLISHER_AUDIO_ARTIFACTS_ROOT=\/opt\/fanaticosos-blog\/publisher\/artifacts\/audio/);
  assert.match(unit, /ReadWritePaths=\/opt\/fanaticosos-blog\/publisher/);
});

test("publisher dispatches jobs through a separate fixed systemd path", async () => {
  const pathUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-publisher-dispatcher.path", import.meta.url), "utf8");
  const serviceUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-publisher-dispatcher.service", import.meta.url), "utf8");
  const dispatcher = await readFile(new URL("../../deploy/publisher/fanaticosos-publisher-dispatcher", import.meta.url), "utf8");
  assert.match(dispatcher, /claim_database_job\.mjs/);
  assert.match(dispatcher, /claim_job "\$job_id"/);
  assert.match(dispatcher, /claim_job "\$deploy_id"/);
  assert.match(serviceUnit, /ReadWritePaths=.*\/publisher\/database/);
  assert.match(unit, /NoNewPrivileges=yes/);
  assert.match(pathUnit, /PathExists=\/opt\/fanaticosos-blog\/publisher\/queue\/\.wake/);
  assert.match(serviceUnit, /ExecStart=\/usr\/local\/sbin\/fanaticosos-publisher-dispatcher/);
  assert.match(dispatcher, /validate_translation_request/);
  assert.match(dispatcher, /from article_contract import validate_request/);
  assert.match(dispatcher, /systemctl start --no-block/);
  assert.match(dispatcher, /fanaticosos-tts@\$job_id\.service/);
  assert.match(dispatcher, /fanaticosos-release@\$job_id\.service/);
  assert.match(dispatcher, /build_release\.mjs[^\n]*--releases-root "\$releases_root"/);
  assert.match(dispatcher, /fanaticosos-music-release@\$job_id\.service/);
  assert.doesNotMatch(dispatcher, /eval /);
});

test("TTS worker failures become private reconciliation evidence", async () => {
  const ttsUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-tts@.service", import.meta.url), "utf8");
  const recorder = await readFile(new URL("../../scripts/publisher/record_tts_exit.mjs", import.meta.url), "utf8");
  assert.match(ttsUnit, /ExecStopPost=.*record_tts_exit\.mjs/);
  assert.match(ttsUnit, /ReadWritePaths=\/opt\/fanaticosos-blog\/jobs\/%i \/opt\/fanaticosos-blog\/publisher\/cache\/tts\/elevenlabs/);
  assert.match(recorder, /La generación de audio no pudo completarse/);
});

test("music publication builds privately then deploys through a root-only unit", async () => {
  const build = await readFile(new URL("../../deploy/systemd/fanaticosos-music-release@.service", import.meta.url), "utf8");
  const deploy = await readFile(new URL("../../deploy/systemd/fanaticosos-music-deploy@.service", import.meta.url), "utf8");
  const failureRecorder = await readFile(new URL("../../scripts/publisher/record_music_deploy_exit.mjs", import.meta.url), "utf8");
  assert.match(build, /User=fanaticosos-blog/);
  assert.match(build, /PrivateNetwork=yes/);
  assert.match(build, /OnSuccess=fanaticosos-music-deploy@%i\.service/);
  assert.match(deploy, /ReadWritePaths=.*\/opt\/fanaticosos-blog\/repository/);
  assert.match(deploy, /deploy_music_release\.sh/);
  assert.match(deploy, /record_music_deploy_exit\.mjs/);
  assert.doesNotMatch(deploy, /User=fanaticosos-blog/);
  assert.match(failureRecorder, /await chown\(temporary, owner\.uid, owner\.gid\)/);
});

test("every validated production deployment becomes the source for later music builds", async () => {
  const production = await readFile(new URL("../../scripts/deployment/deploy_cloudflare_production.sh", import.meta.url), "utf8");
  const articleBuild = await readFile(new URL("../../scripts/publisher/build_release.mjs", import.meta.url), "utf8");
  const productionUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-production-deploy@.service", import.meta.url), "utf8");
  assert.match(productionUnit, /ReadWritePaths=.*\/opt\/fanaticosos-blog\/repository/);
  const failureRecorder = await readFile(new URL("../../scripts/publisher/record_production_deploy_exit.mjs", import.meta.url), "utf8");
  const music = await readFile(new URL("../../scripts/deployment/deploy_music_release.sh", import.meta.url), "utf8");
  const musicBuild = await readFile(new URL("../../scripts/publisher/build_music_release.mjs", import.meta.url), "utf8");
  assert.match(production, /scripts\/publisher\/select_release\.mjs/);
  assert.match(production, /--releases-root "\$data_root\/publisher\/releases" --job-id "\$job_id"/);
  assert.match(production, /readonly domains=\("https:\/\/fanaticosos\.com"/);
  assert.doesNotMatch(production, /readonly domains=\("\$deployment_url"/);
  assert.match(production, /release homepage checksum is invalid/);
  assert.match(production, /items = \[\("\/", ""\), \(routes\.get\("es"\), ""\), \(routes\.get\("en"\), ""\)\]/);
  assert.match(production, /deployments\/\$rollback_id\/rollback/);
  assert.match(production, /canonical_deployment/);
  assert.match(production, /The previous validated deployment was restored/);
  assert.match(articleBuild, /homepageSha256: await sha256\(join\(temporary, "dist", "index\.html"\)\)/);
  assert.match(articleBuild, /"src\/data\/game-center\.json"/);
  assert.match(productionUnit, /ReadWritePaths=\/opt\/fanaticosos-blog\/publisher\/releases \/opt\/fanaticosos-blog\/repository \/run\/lock/);
  assert.match(productionUnit, /TimeoutStartSec=35min/);
  assert.match(productionUnit, /TimeoutStopSec=2min/);
  const deploymentTimeouts = await readFile(new URL("../lib/deployment-timeouts.mjs", import.meta.url), "utf8");
  assert.match(deploymentTimeouts, /RUNNING_DEPLOYMENT_TIMEOUT_MS = 40 \* 60 \* 1000/);
  assert.match(production, /trap 'rollback_on_signal SIGTERM' TERM/);
  assert.match(production, /readonly validation_deadline=\$\(\(SECONDS \+ 20 \* 60\)\)/);
  assert.match(failureRecorder, /await chown\(temporary, owner\.uid, owner\.gid\)/);
  assert.doesNotMatch(music, /select_release\.mjs/);
  assert.match(musicBuild, /"src\/content\/articles", "src\/data\/game-center\.json", "public\/audio", "public\/images", "public\/uploads"/);
});

test("article releases preserve the selected production content set", async () => {
  const build = await readFile(new URL("../../scripts/publisher/build_release.mjs", import.meta.url), "utf8");
  const releaseUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-release@.service", import.meta.url), "utf8");
  assert.match(build, /"src\/content\/articles", "src\/data\/game-center\.json", "public\/audio", "public\/images", "public\/uploads"/);
  assert.match(build, /join\(releasesRoot, "current"\)/);
  assert.match(releaseUnit, /--releases-root \/opt\/fanaticosos-blog\/publisher\/releases/);
});

test("article releases bind immutable application source and Pages Functions", async () => {
  const build = await readFile(new URL("../../scripts/publisher/build_release.mjs", import.meta.url), "utf8");
  const preview = await readFile(new URL("../../scripts/deployment/deploy_cloudflare_preview.sh", import.meta.url), "utf8");
  const production = await readFile(new URL("../../scripts/deployment/deploy_cloudflare_production.sh", import.meta.url), "utf8");
  assert.match(build, /release source commit changed before assembly/);
  assert.match(build, /functionsSha256/);
  assert.doesNotMatch(build, /localeCompare/);
  assert.match(build, /a\.name < b\.name \? -1 : a\.name > b\.name \? 1 : 0/);
  assert.match(build, /complete release must contain exactly 32 NFL logos/);
  assert.match(build, /"\/api\/participa\/config"/);
  for (const deployment of [preview, production]) {
    assert.match(deployment, /release Functions checksum is invalid/);
    assert.doesNotMatch(deployment, /os\.walk\(root\)/);
    assert.match(deployment, /sorted\(os\.scandir\(directory\), key=lambda item: item\.name\)/);
    assert.match(deployment, /cd "\$release_root"/);
    assert.match(deployment, /for path in application\.get\("requiredPaths", \[\]\)/);
    assert.match(deployment, /if path\.startswith\("\/api\/"\)/);
    assert.match(deployment, /for (?:path|item) in "\$\{manifest_values\[@\]:1\}"/);
  }
  assert.match(preview, /status" == 302 && "\$redirect" == https:\/\/fanaticosos\.cloudflareaccess\.com/);
  assert.match(preview, /"accessProtected": access_protected == "true"/);
});

test("article release workers read authoritative SQLite state and immutable audio", async () => {
  const releaseUnit = await readFile(new URL("../../deploy/systemd/fanaticosos-release@.service", import.meta.url), "utf8");
  const builder = await readFile(new URL("../../scripts/publisher/build_release.mjs", import.meta.url), "utf8");
  assert.match(releaseUnit, /--database \/opt\/fanaticosos-blog\/publisher\/database\/publisher\.sqlite/);
  assert.match(builder, /readDatabaseDraft/);
  assert.match(builder, /readDatabaseTranslationState/);
  assert.match(builder, /readDatabaseAudioState/);
  assert.match(builder, /openDatabase\(databasePath, \{ readOnly: true, migrate: false \}\)/);
  assert.match(builder, /accepted audio is outside the private artifact store/);
});

test("release retention is fixed, private, and bounded by the approved policy", async () => {
  const service = await readFile(new URL("../../deploy/systemd/fanaticosos-release-retention.service", import.meta.url), "utf8");
  const timer = await readFile(new URL("../../deploy/systemd/fanaticosos-release-retention.timer", import.meta.url), "utf8");
  assert.match(service, /--keep-successful 10 --failed-days 30 --apply/);
  assert.match(service, /PrivateNetwork=yes/);
  assert.match(service, /ProtectSystem=strict/);
  assert.match(service, /ReadWritePaths=\/opt\/fanaticosos-blog\/publisher\/releases/);
  assert.match(timer, /OnCalendar=daily/);
  assert.match(timer, /Persistent=true/);
});

test("Game Center automation is adaptive, bounded, and production-safe", async () => {
  const service = await readFile(new URL("../../deploy/systemd/fanaticosos-game-center-update.service", import.meta.url), "utf8");
  const timer = await readFile(new URL("../../deploy/systemd/fanaticosos-game-center-update.timer", import.meta.url), "utf8");
  const runner = await readFile(new URL("../../deploy/publisher/fanaticosos-game-center-automation", import.meta.url), "utf8");
  const publishService = await readFile(new URL("../../deploy/systemd/fanaticosos-game-center-publish.service", import.meta.url), "utf8");
  const publishRunner = await readFile(new URL("../../deploy/publisher/fanaticosos-game-center-publish", import.meta.url), "utf8");
  const automation = await readFile(new URL("../../scripts/publisher/run_game_center_automation.mjs", import.meta.url), "utf8");
  assert.match(timer, /OnUnitActiveSec=10min/);
  assert.match(timer, /RandomizedDelaySec=45s/);
  assert.match(timer, /Persistent=true/);
  assert.match(service, /ProtectSystem=strict/);
  assert.match(service, /ReadWritePaths=\/opt\/fanaticosos-blog\/publisher/);
  assert.match(service, /OnSuccess=fanaticosos-game-center-publish\.service/);
  assert.match(publishService, /ExecStart=\/usr\/local\/sbin\/fanaticosos-game-center-publish/);
  assert.match(publishRunner, /fanaticosos-blog-admin publish-game-center/);
  assert.doesNotMatch(runner, /deploy_cloudflare_production\.sh/);
  assert.doesNotMatch(runner, /record_game_center_deployment/);
  assert.match(runner, /\[\[ -f "\$ready" \]\] \|\| exit 0/);
  assert.match(runner, /validated for automatic publication/);
  assert.match(automation, /GAME_INTERVAL_MS = 10 \* 60 \* 1000/);
  assert.match(automation, /DAILY_INTERVAL_MS = 24 \* 60 \* 60 \* 1000/);
  assert.match(automation, /Producción permanece intacta/);
  assert.doesNotMatch(automation, /deploy_cloudflare_production/);
  assert.match(automation, /event: "game-center-ready"/);
  const helper = await readFile(new URL("../../deploy/admin/fanaticosos-blog-admin", import.meta.url), "utf8");
  assert.match(helper, /command_publish_game_center\(\)/);
  assert.match(helper, /publish-game-center EXPECTED_COMMIT/);
});

test("Game Center automation reuses only proposals based on the current published release", async () => {
  const { pendingProposal } = await import("../../scripts/publisher/run_game_center_automation.mjs");
  const { mkdtemp, mkdir, symlink, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const releasesRoot = await mkdtemp(join(tmpdir(), "fanaticosos-gc-"));
  try {
    const jobId = `release-${"a".repeat(32)}-r1-deadbeef`;
    const baseJobId = `release-${"b".repeat(32)}-r1-deadbeef`;
    await mkdir(join(releasesRoot, jobId, "release"), { recursive: true });
    await mkdir(join(releasesRoot, baseJobId, "release"), { recursive: true });
    await symlink(join(baseJobId, "release"), join(releasesRoot, "current"));
    const candidate = { schemaVersion: 1, updatedAt: "2026-09-14T00:00:00Z", nextGame: { id: "next" } };
    await writeFile(join(releasesRoot, jobId, "game-center.json"), JSON.stringify({ ...candidate, updatedAt: "2026-09-13T00:00:00Z" }));
    await writeFile(join(releasesRoot, jobId, "release", "release-manifest.json"), JSON.stringify({ releaseKind: "game-center", deployment: "disabled", baseReleaseJobId: baseJobId }));
    assert.equal(await pendingProposal({ releasesRoot, state: { pendingJobId: jobId }, candidate }), jobId);
    await rm(join(releasesRoot, "current"));
    await symlink(join(jobId, "release"), join(releasesRoot, "current"));
    assert.equal(await pendingProposal({ releasesRoot, state: { pendingJobId: jobId }, candidate }), null);
    assert.equal(await pendingProposal({ releasesRoot, state: { pendingJobId: jobId }, candidate: { ...candidate, nextGame: { id: "other" } } }), null);
    assert.equal(await pendingProposal({ releasesRoot, state: { pendingJobId: "release-bad" }, candidate }), null);
    assert.equal(await pendingProposal({ releasesRoot, state: {}, candidate }), null);
  } finally {
    await rm(releasesRoot, { recursive: true, force: true });
  }
});

test("the dispatcher sweeps on a timer, not only when a wake file appears", async () => {
  const dispatcher = await readFile(new URL("../../deploy/publisher/fanaticosos-publisher-dispatcher", import.meta.url), "utf8");
  const scanStart = dispatcher.indexOf("shopt -s nullglob");
  const wakeRemoval = dispatcher.indexOf('rm -f -- "$queue_root/.wake"');
  assert.ok(wakeRemoval !== -1, "the dispatcher consumes the wake file");
  assert.ok(wakeRemoval < scanStart,
    "the wake file is consumed before the scan, so a job queued mid-scan earns another dispatch");
  assert.equal(dispatcher.indexOf('rm -f -- "$queue_root/.wake"', wakeRemoval + 1), -1,
    "it is consumed once, not again at the end");

  // Consuming it first means a dispatcher killed mid-scan leaves no wake file
  // and nobody coming. The timer is what stops that from being silent.
  const timer = await readFile(new URL("../../deploy/systemd/fanaticosos-publisher-dispatcher.timer", import.meta.url), "utf8");
  assert.match(timer, /OnUnitInactiveSec=1min/);
  assert.match(timer, /Persistent=true/);
  assert.match(timer, /Unit=fanaticosos-publisher-dispatcher\.service/);
});

test("the admin can say whether anything is pulling the queue", async () => {
  const { readFile } = await import("node:fs/promises");
  const helper = await readFile(new URL("../../deploy/admin/fanaticosos-blog-admin", import.meta.url), "utf8");

  // The audio job that sat queued for half an hour was invisible: nothing on
  // the machine would report a directory waiting with no dispatcher coming.
  assert.match(helper, /command_dispatcher_status\(\)/);
  assert.match(helper, /^ {2}dispatcher-status$/m);
  assert.match(helper, /dispatcher-status\)\n\s+\[\[ \$# == 0 \]\]/);

  // All three things that answer "is it stuck" have to be reported.
  assert.match(helper, /fanaticosos-publisher-dispatcher\.path/);
  assert.match(helper, /fanaticosos-publisher-dispatcher\.timer/);
  // Each queue entry is judged by its job's own row, because a directory
  // proves nothing: the 69-day-old entry this command first found belongs to
  // an article that published fine in October. The four verdicts have to be
  // distinguishable, or the command cries wolf.
  assert.match(helper, /job-status --database/);
  assert.match(helper, /WAITING_TOTAL=/);
  assert.match(helper, /LEFTOVER_TOTAL=/);
  assert.match(helper, /STUCK_TOTAL=/);
  assert.match(helper, /ABANDONED=%s.*lease expired/);

  // Only a job nobody came for and one whose worker died are worth waking
  // anyone for; litter is reported and left alone. This is the gap
  // protected-tests.txt records as 14.4.
  assert.match(helper, /\(\( stuck == 0 \)\) \|\| stop/);
  assert.doesNotMatch(helper, /either stuck or never cleaned up/);

  // A path unit or sweep timer that is not listening must fail the command,
  // not sit quietly in the output waiting to be noticed.
  assert.match(helper, /queued jobs will never start/);
  assert.match(helper, /sweep timer is not active/);

  // The queue path must be a real variable, not an empty expansion that would
  // make the command walk the filesystem root and report nothing wrong.
  assert.match(helper, /readonly queue_root="\$publisher_data\/queue"/);
});

test("a weekly-song change validates the homepage, not the article's audio", async () => {
  const { readFile } = await import("node:fs/promises");
  const deploy = await readFile(new URL("../../scripts/deployment/deploy_cloudflare_production.sh", import.meta.url), "utf8");
  const build = await readFile(new URL("../../scripts/publisher/build_music_release.mjs", import.meta.url), "utf8");

  // The song plays from Navidrome, outside the site. A music release carries
  // the article release's manifest forward, audio and all, and used to
  // re-download both MP3s from three domains to prove a homepage edit: 18 MB
  // a piece, minutes on 2026-12-22 and a rolled-back publication in October.
  assert.match(deploy, /music_release = manifest\.get\("releaseKind"\) == "music"/);
  assert.match(deploy, /if music_release:\n        continue/);

  // What it must prove instead is that the live homepage names the new song.
  assert.match(build, /musicStreamUrl: settings\.music\.weeklySong\.streamUrl/);
  assert.match(deploy, /expectations\["\/"\] = stream_url/);
  assert.match(deploy, /music release manifest is missing its weekly-song stream URL/);
  assert.match(deploy, /grep -qF -- "\$expected"/);

  // Cloudflare serves the homepage a few bytes different from the built file
  // (20169 against 20181 on 2026-12-22), so it is proved by content, never by
  // checksum: hashing it would fail every song change and roll the site back.
  // homepageSha256 proves the local bundle before upload, and the script
  // already says it is not what the live page is judged by. The expectation
  // carried to the validation loop is the stream URL, not that hash.
  assert.doesNotMatch(deploy, /expectations\["\/"\] = homepage_checksum/);
  assert.match(deploy, /The checksum above proves the immutable local release bundle/);

  // An article publication keeps its full audio validation.
  assert.match(deploy, /release manifest \{key\} is invalid/);
  assert.match(deploy, /release manifest produced too few validation targets/);
});
