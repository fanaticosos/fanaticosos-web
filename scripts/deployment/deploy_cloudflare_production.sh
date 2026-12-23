#!/usr/bin/env bash
set -euo pipefail

stop() { echo "STOP: $*" >&2; exit 1; }

[[ "$(hostname)" == "papabear" ]] || stop "Wrong server. Expected papabear."
[[ "$(id -u)" == "0" ]] || stop "Production deployment must run through the restricted root helper."
[[ $# == 3 ]] || stop "Expected REPOSITORY DATA_ROOT RELEASE_JOB_ID."

readonly repository="$1"
readonly data_root="$2"
readonly job_id="$3"
readonly service_account="fanaticosos-blog"
readonly credential_file="/etc/fanaticosos-blog/cloudflare-pages.env"
readonly project_name="fanaticosos-web"
readonly production_branch="main"
readonly job_root="$data_root/publisher/releases/$job_id"
readonly release_root="$job_root/release"
readonly dist_root="$release_root/dist"
readonly manifest="$release_root/release-manifest.json"
readonly receipt="$job_root/cloudflare-production.json"
readonly log_file="$job_root/cloudflare-production.log"
readonly wrangler="$repository/node_modules/.bin/wrangler"

[[ "$job_id" =~ ^release-[0-9a-f]{32}-r[1-9][0-9]*-[0-9a-f]{8}$ ]] || stop "Invalid release job ID."
[[ -f "$credential_file" && ! -L "$credential_file" ]] || stop "Cloudflare credential is missing."
[[ "$(stat -c '%U:%G:%a' "$credential_file")" == "root:root:600" ]] || stop "Cloudflare credential permissions are incorrect."
[[ -f "$manifest" && -d "$dist_root" ]] || stop "Validated release bundle is missing."
if [[ -e "$receipt" ]]; then
  stop "This release already has a completed Cloudflare production record."
fi
if [[ -e "$log_file" ]]; then
  mv "$log_file" "$job_root/cloudflare-production-failed-$(date -u +%Y%m%dT%H%M%SZ).log"
fi
[[ -x "$wrangler" ]] || stop "Pinned Wrangler runtime is missing."
exec 9> /run/lock/fanaticosos-cloudflare-production.lock
flock -n 9 || stop "Another production deployment is in progress."

mapfile -t manifest_values < <(python3 - "$manifest" "$dist_root" "$data_root/publisher/releases/current" <<'PY'
import hashlib, json, os, sys
manifest_path, dist_root, selected = sys.argv[1:]
release_root = os.path.dirname(dist_root)

def directory_sha256(root):
    digest = hashlib.sha256()
    def visit(directory):
        for entry in sorted(os.scandir(directory), key=lambda item: item.name):
            if entry.is_dir(follow_symlinks=False):
                visit(entry.path)
            elif entry.is_file(follow_symlinks=False):
                relative = os.path.relpath(entry.path, root).replace(os.sep, "/")
                digest.update(relative.encode()); digest.update(b"\0")
                with open(entry.path, "rb") as handle: digest.update(handle.read())
                digest.update(b"\0")
            else:
                raise SystemExit(f"release Functions entry is not a regular file: {entry.path}")
    visit(root)
    return digest.hexdigest()
with open(manifest_path, encoding="utf-8") as handle:
    manifest = json.load(handle)
if manifest.get("schemaVersion") != 1 or manifest.get("deployment") != "disabled":
    raise SystemExit("release manifest is not deployment-disabled schema version 1")
if manifest.get("releaseKind") == "game-center" or manifest.get("baseReleaseJobId") is not None:
    selected_job_id = os.path.basename(os.path.dirname(os.path.realpath(selected)))
    if manifest.get("baseReleaseJobId") != selected_job_id:
        raise SystemExit("Release is stale; rebuild from current production content")
music_release = manifest.get("releaseKind") == "music"
commit = manifest.get("commit", "")
if len(commit) != 40 or any(c not in "0123456789abcdef" for c in commit):
    raise SystemExit("release manifest commit is invalid")
routes = manifest.get("routes", {})
assets = manifest.get("assets", {})
application = manifest.get("application", {})
functions_root = os.path.join(release_root, "functions")
if not os.path.isdir(functions_root) or directory_sha256(functions_root) != application.get("functionsSha256"):
    raise SystemExit("release Functions checksum is invalid")
if application.get("nflLogoCount") != 32:
    raise SystemExit("release NFL logo count is invalid")
homepage_checksum = manifest.get("homepageSha256", "")
if len(homepage_checksum) != 64:
    raise SystemExit("release homepage checksum is invalid")
# The checksum above proves the immutable local release bundle. Cloudflare may
# transform HTML at the edge, so remote HTML is checked for a successful,
# non-empty response while immutable binary assets remain byte-exact.
items = [("/", ""), (routes.get("es"), ""), (routes.get("en"), "")]
for key in ("esAudio", "enAudio"):
    asset = assets.get(key, {})
    path = asset.get("path", "")
    checksum = asset.get("sha256", "")
    if not path.startswith("public/audio/") or not path.endswith(".mp3") or len(checksum) != 64:
        raise SystemExit(f"release manifest {key} is invalid")
    # A music release carries the article release's manifest forward, audio
    # and all, but it changed none of it: the weekly song plays from
    # Navidrome, outside the site. Validating those MP3s pulled 18 MB back
    # down the wire three times for a homepage edit, which on 2026-12-22 took
    # minutes and in October timed out and rolled a publication back. What a
    # music release has to prove is that the homepage now names the new song.
    if music_release:
        continue
    items.append(("/" + path.removeprefix("public/"), checksum))
for path in application.get("requiredPaths", []):
    if path not in [item[0] for item in items]: items.append((path, ""))
expectations = {}
# Each article route carries a run of its own description, proved against the
# page that was actually built. Without this the routes are checked for a
# successful, non-empty response alone, so a stale page answering 200 at the
# same URL passes. A route whose text could not be proved locally carries
# nothing and stays as permissive as before.
for route, text in (manifest.get("expectations") or {}).items():
    if isinstance(route, str) and isinstance(text, str) and text:
        expectations[route] = text
if music_release:
    stream_url = manifest.get("musicStreamUrl", "")
    if not isinstance(stream_url, str) or not stream_url.startswith("https://"):
        raise SystemExit("music release manifest is missing its weekly-song stream URL")
    if "/" not in [item[0] for item in items]:
        items.append(("/", ""))
    expectations["/"] = stream_url
if len(items) < 2:
    raise SystemExit("release manifest produced too few validation targets")
for path, checksum in items:
    if not isinstance(path, str) or not path.startswith("/"):
        raise SystemExit("release path is invalid")
    if path.startswith("/api/"):
        continue
    local = os.path.join(dist_root, path.lstrip("/"))
    if path.endswith("/"):
        local = os.path.join(local, "index.html")
    if os.path.commonpath((os.path.realpath(dist_root), os.path.realpath(local))) != os.path.realpath(dist_root):
        raise SystemExit(f"release output escapes dist root: {path}")
    if not os.path.isfile(local) or os.path.getsize(local) == 0:
        raise SystemExit(f"release output is missing: {path}")
    if checksum:
        with open(local, "rb") as handle:
            actual = hashlib.sha256(handle.read()).hexdigest()
        if actual != checksum:
            raise SystemExit(f"release checksum mismatch: {path}")
print(commit)
for path, checksum in items:
    print(f"{path}\t{checksum}\t{expectations.get(path, '')}")
PY
)
# A music release validates the homepage alone, so the old floor of six
# values belonged to an article publication. The count that matters is
# enforced above, where the release kind is known.
[[ ${#manifest_values[@]} -ge 2 ]] || stop "Release manifest validation returned too few values."
readonly commit="${manifest_values[0]}"

set -a
# shellcheck disable=SC1090
source "$credential_file"
set +a
[[ "$CLOUDFLARE_ACCOUNT_ID" == "500cc7e82e34b5837b06a22ffee9f162" ]] || stop "Cloudflare account ID mismatch."
[[ "$CLOUDFLARE_PAGES_PROJECT" == "$project_name" ]] || stop "Cloudflare project mismatch."

readonly api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/pages/projects/$project_name"
readonly project_json="$(curl --fail --silent --show-error --max-time 180 --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api")"
readonly before_json="$(curl --fail --silent --show-error --max-time 180 --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$api/deployments?env=production&per_page=10")"
mapfile -t deployment_state < <(python3 - "$project_json" "$before_json" <<'PY'
import json, sys
project = json.loads(sys.argv[1]).get("result") or {}
current = project.get("canonical_deployment") or {}
results = json.loads(sys.argv[2]).get("result", [])
if not current.get("id"):
    raise SystemExit("canonical production deployment is missing")
previous = next((item for item in results if item.get("id") != current.get("id")), None)
if previous is None:
    raise SystemExit("previous production deployment is missing")
current_commit = ((current.get("source") or {}).get("config") or {}).get("commit_hash", "")
print(current.get("id", ""))
print(current.get("url", ""))
print(current_commit)
print(previous.get("id", ""))
print(previous.get("url", ""))
PY
)
[[ ${#deployment_state[@]} == 5 ]] || stop "Could not resolve current and rollback production deployments."

umask 0077
shopt -s nullglob
temporary_logs=("$job_root"/.cloudflare-production.log.*)
shopt -u nullglob
deployment_url=""
rollback_id="${deployment_state[0]}"
rollback_url="${deployment_state[1]}"
production_changed=false
rollback_production() {
  local rollback_response
  rollback_response="$(curl --fail --silent --show-error --max-time 180 \
    --request POST --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    --header "Content-Type: application/json" --data '{}' \
    "$api/deployments/$rollback_id/rollback")" || return 1
  python3 -c 'import json,sys; value=json.load(sys.stdin); assert value.get("success") is True; assert (value.get("result") or {}).get("id")' \
    <<<"$rollback_response"
}
rollback_on_signal() {
  local signal="$1"
  trap - TERM INT
  if [[ "$production_changed" == true ]]; then
    rollback_production || echo "STOP: Received $signal after upload and rollback failed." >&2
  fi
  unset CLOUDFLARE_API_TOKEN
  exit 143
}
trap 'rollback_on_signal SIGTERM' TERM
trap 'rollback_on_signal SIGINT' INT
if [[ ${#temporary_logs[@]} == 1 ]]; then
  temporary_log="${temporary_logs[0]}"
  uploaded_url="$(grep -Eo 'https://[a-zA-Z0-9.-]+\.pages\.dev' "$temporary_log" | tail -n 1)"
  if [[ "$uploaded_url" == "${deployment_state[1]}" ]]; then
    # The upload is current; the prior deployment is the rollback target.
    deployment_url="${deployment_state[1]}"
    rollback_id="${deployment_state[3]}"
    rollback_url="${deployment_state[4]}"
    production_changed=true
  elif [[ "$uploaded_url" == "${deployment_state[4]}" ]]; then
    # A previous validation restored the old deployment, so production aliases
    # no longer point at the uploaded candidate. Preserve its diagnostics and
    # upload the same immutable release again before validating those aliases.
    rollback_id="${deployment_state[0]}"
    rollback_url="${deployment_state[1]}"
    mv "$temporary_log" "$job_root/cloudflare-production-rolled-back-$(date -u +%Y%m%dT%H%M%SZ).log"
    temporary_log="$job_root/.cloudflare-production.log.$$"
    echo "Re-uploading the immutable release after a completed rollback."
  else
    # The marker can refer to an older candidate after more than one rollback.
    # Archive it and start a clean upload of the already validated bundle.
    mv "$temporary_log" "$job_root/cloudflare-production-interrupted-$(date -u +%Y%m%dT%H%M%SZ).log"
    temporary_log="$job_root/.cloudflare-production.log.$$"
    echo "Re-uploading the immutable release after an interrupted retry."
  fi
  [[ -n "$deployment_url" ]] && echo "Resuming validation of the already-uploaded production deployment."
elif [[ ${#temporary_logs[@]} == 0 ]]; then
  temporary_log="$job_root/.cloudflare-production.log.$$"
else
  # A failed validated deployment can leave more than one private temporary
  # log when an operator retries after the automatic rollback. None of those
  # logs is authoritative once production points back at the rollback target;
  # archive them and upload the same immutable release again.
  # More than one marker means previous recovery attempts were interrupted.
  # The immutable bundle is still validated locally and Wrangler creates a new
  # deployment, so archive the ambiguous markers and start a clean upload.
  for candidate_log in "${temporary_logs[@]}"; do
    mv "$candidate_log" "$job_root/cloudflare-production-rolled-back-$(date -u +%Y%m%dT%H%M%SZ)-$(basename "$candidate_log").log"
  done
  temporary_log="$job_root/.cloudflare-production.log.$$"
  echo "Re-uploading the immutable release after a completed rollback."
fi
cd "$release_root"
if [[ -z "$deployment_url" ]]; then
  if ! timeout 30m runuser -u "$service_account" -- env \
    HOME="$data_root" PATH="/opt/nodejs/current/bin:/usr/bin:/bin" \
    CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID" \
    "$wrangler" pages deploy "$dist_root" --project-name "$project_name" \
      --branch "$production_branch" --commit-hash "$commit" \
      --commit-message "Validated Papabear production $job_id" --commit-dirty=false >"$temporary_log" 2>&1; then
    unset CLOUDFLARE_API_TOKEN
    mv "$temporary_log" "$log_file"; chown "$service_account:$service_account" "$log_file"; chmod 0600 "$log_file"
    stop "Wrangler production upload failed; private diagnostics were preserved."
  fi
  deployment_url="$(grep -Eo 'https://[a-zA-Z0-9.-]+\.pages\.dev' "$temporary_log" | tail -n 1)"
  [[ -n "$deployment_url" ]] && production_changed=true
fi

[[ "$deployment_url" =~ ^https://[a-zA-Z0-9.-]+\.pages\.dev$ ]] || stop "Wrangler did not return a valid deployment URL."
# Cloudflare Access protects immutable *.pages.dev deployment URLs, including
# production uploads. Validate the public production aliases after the upload;
# the immutable URL is still retained in the receipt for audit and rollback.
readonly domains=("https://fanaticosos.com" "https://www.fanaticosos.com" "https://fanaticosos-web.pages.dev")
readonly validation_deadline=$((SECONDS + 20 * 60))
for domain in "${domains[@]}"; do
  for item in "${manifest_values[@]:1}"; do
    # Tab is IFS whitespace, so read collapses the two tabs of a line whose
    # checksum is empty, puts the expected text in checksum and leaves expected
    # empty. On 2026-12-23 that compared a page's sha256 against the article's
    # own prose, failed forty times and rolled a good publication back. The
    # weekly song's homepage line has the same shape, so it was waiting to do
    # the same there. Split the three fields by hand instead.
    path="${item%%$'\t'*}"
    item_rest="${item#*$'\t'}"
    checksum="${item_rest%%$'\t'*}"
    expected="${item_rest#*$'\t'}"
    passed=false
    # Cloudflare Pages aliases can lag behind the immutable deployment URL.
    # Wait up to two minutes per required artifact instead of accepting a
    # partially propagated production deployment.
    for attempt in $(seq 1 40); do
      (( SECONDS < validation_deadline )) || break
      temporary_body="$job_root/.cloudflare-body.$$"
      if curl --fail --silent --show-error --max-time 180 --output "$temporary_body" "$domain$path"; then
        # Cloudflare serves the homepage a few bytes different from the built
        # file, so it is proved by what it says, not by its checksum.
        if [[ -s "$temporary_body" && ( -z "$checksum" || "$(sha256sum "$temporary_body" | cut -d' ' -f1)" == "$checksum" ) ]] &&
           { [[ -z "$expected" ]] || grep -qF -- "$expected" "$temporary_body"; }; then passed=true; fi
      fi
      rm -f "$temporary_body"
      [[ "$passed" == true ]] && break
      sleep 3
    done
    if [[ "$passed" != true ]]; then
      rollback_production || stop "Production validation failed for $domain$path, and rollback also failed."
      unset CLOUDFLARE_API_TOKEN
      stop "Production validation failed for $domain$path. The previous validated deployment was restored."
    fi
  done
done
unset CLOUDFLARE_API_TOKEN
production_changed=false
trap - TERM INT

# The locally selected release is the source for later music-only builds. Keep it
# aligned with the production bundle that just passed validation, regardless of
# whether this deployment was initiated by an article or a music update.
runuser -u "$service_account" -- /opt/nodejs/current/bin/node \
  "$repository/scripts/publisher/select_release.mjs" \
  --releases-root "$data_root/publisher/releases" --job-id "$job_id"

mv "$temporary_log" "$log_file"; chown "$service_account:$service_account" "$log_file"; chmod 0600 "$log_file"
python3 - "$receipt" "$job_id" "$deployment_url" "$commit" "$rollback_id" "$rollback_url" <<'PY'
import json, os, sys, tempfile
from datetime import datetime, timezone
path, job_id, url, commit, rollback_id, rollback_url = sys.argv[1:]
value = {"schemaVersion": 1, "environment": "production", "jobId": job_id,
 "branch": "main", "url": url, "commit": commit,
 "validatedAt": datetime.now(timezone.utc).isoformat(), "productionChanged": True,
 "rollbackDeploymentId": rollback_id, "rollbackUrl": rollback_url,
 "domains": ["https://fanaticosos.com", "https://www.fanaticosos.com", "https://fanaticosos-web.pages.dev"]}
directory = os.path.dirname(path)
fd, temporary = tempfile.mkstemp(prefix=".cloudflare-production.", dir=directory)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as handle: json.dump(value, handle, indent=2); handle.write("\n")
    os.chmod(temporary, 0o600); os.chown(temporary, os.stat(directory).st_uid, os.stat(directory).st_gid); os.replace(temporary, path)
finally:
    if os.path.exists(temporary): os.unlink(temporary)
PY
echo "PASS: Validated Cloudflare production deployment completed."
echo "Deployment URL: $deployment_url"
echo "Rollback deployment: $rollback_id"
