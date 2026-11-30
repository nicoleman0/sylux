#!/usr/bin/env bash
set -Eeuo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
# shellcheck source=scripts/release-bundle.sh
source scripts/release-bundle.sh

mode=${1:?Expected rehearse or publish.}
version=${RELEASE_VERSION:?}
commit=${RELEASE_SOURCE:?}
run_id=${QUALIFICATION_RUN:?}
channel=$(release_channel "$version") || fail 'Expected vX.Y.Z or vX.Y.Z-beta.N.'
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail 'Expected the full release source SHA.'
[[ "${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "$GITHUB_REF" == refs/heads/* ]] ||
  fail 'Dispatch promotion on a branch.'
case "$mode" in
  rehearse)
    [[ "$commit" == "$GITHUB_SHA" ]] || fail 'Dispatch rehearsal on the qualification commit.'
    branch=${GITHUB_REF#refs/heads/}
    ;;
  publish)
    check_release_publish_request "$version" || fail 'The repository owner must dispatch publication on main.'
    git fetch --no-tags origin refs/heads/main
    git merge-base --is-ancestor "$commit" FETCH_HEAD || fail 'The release source must be on main.'
    branch=main
    ;;
  *) fail 'Expected rehearse or publish.' ;;
esac

work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sylux-promotion.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
python3 scripts/release-receipt.py fetch "$run_id" "$branch" "$commit" "$version" "$work/bundle"
bundle=$work/bundle
docker_manifest=$(jq -er .packages.docker.manifest_sha256 "$bundle/receipt.json")
native_manifest=$(jq -er .packages.native.manifest_sha256 "$bundle/receipt.json")
verify_release_bundle "$bundle/docker" "$version" "$commit" "$docker_manifest"
native_helper=deploy/lxc/install/sylux-install.sh
bash "$native_helper" verify "$bundle/native" "$version" "$commit" "$native_manifest"

docker_assets=(SHA256SUMS "${release_assets[@]}" install-sylux.sh)
native_assets=(SHA256SUMS-native "sylux-$version-linux-amd64.tar.gz" install-sylux-lxc.sh)
files=("${docker_assets[@]/#/$bundle/docker/}" "${native_assets[@]/#/$bundle/native/}")
printf 'Verified %s (%s) from %s, qualification run %s. Registry alias: %s.\n' \
  "$version" "$channel" "$commit" "$run_id" "$(release_alias "$version")" |
  tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
printf '\n' >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
sed 's/^/    /' "$bundle/receipt.json" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
if [[ "$mode" == rehearse ]]; then
  printf 'Dry promotion verified %s assets. No tag, release or registry writes.\n' "${#files[@]}" |
    tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit
fi

target=$(release_tag_target "$version") || fail 'Could not read the remote release tag.'
if [[ -z "$target" ]]; then
  gh api "repos/$GITHUB_REPOSITORY/git/refs" --method POST \
    --raw-field "ref=refs/tags/$version" --raw-field "sha=$commit" >/dev/null
fi
check_release_tag "$version" "$commit" || fail 'The remote tag does not point to the qualified source.'

flags=()
if [[ "$channel" == beta ]]; then
  flags=(--prerelease)
fi
cat > "$work/release-notes.md" <<EOF_NOTES
Sylux $version for Linux amd64. For Docker, download install-sylux.sh and follow the quick start in docker-beta.md.

Verify SHA256SUMS, load sylux-image.tar.gz, and pin Compose to the loaded image ID as described in the guide.
For a native installation in Debian 13 Proxmox LXC, verify SHA256SUMS-native and follow https://github.com/nicoleman0/sylux/blob/$commit/docs/lxc.md.
Source commit: $commit
Native SHA256SUMS-native: $native_manifest
Source, browser and packaged Docker image recovery checks passed in https://github.com/$GITHUB_REPOSITORY/actions/runs/$run_id. Native CI used an offline Debian 13 fixture.
The native beta.10-to-stable comparison used byte-identical executables and covers package version replacement and data persistence.
Physical durability and general schema upgrade support are outside qualification. Keep independent copies.
Feedback: hello@corvus-dev.com
EOF_NOTES
gh release create "$version" "${files[@]}" --verify-tag --title "Sylux $version" "${flags[@]}" \
  --latest=false --draft --notes-file "$work/release-notes.md"
gh release view "$version" --json assets > "$work/assets.json"
python3 - "$work/assets.json" "${docker_assets[@]}" "${native_assets[@]}" <<'PY'
import json, pathlib, sys
assets = json.loads(pathlib.Path(sys.argv[1]).read_text())["assets"]
if sorted(asset["name"] for asset in assets) != sorted(sys.argv[2:]) or any(asset["size"] <= 0 for asset in assets):
    sys.exit("Published release assets have unexpected names or sizes.")
PY

public=$work/public
mkdir -p "$public/docker" "$public/native"
gh release edit "$version" --draft=false --latest=false
fetch_assets() {
  local directory=$1 asset
  shift
  for asset in "$@"; do
    download "$version" "$directory" "$asset" || return 1
  done
}
if ! fetch_assets "$public/docker" "${docker_assets[@]}" ||
   ! fetch_assets "$public/native" "${native_assets[@]}" ||
   ! verify_release_bundle "$public/docker" "$version" "$commit" "$docker_manifest" ||
   ! bash "$native_helper" verify "$public/native" "$version" "$commit" "$native_manifest"; then
  gh release edit "$version" --draft
  exit 1
fi
if [[ "$channel" == stable ]]; then
  gh release edit "$version" --latest
fi
printf 'docker-manifest=%s\n' "$docker_manifest" >> "$GITHUB_OUTPUT"
