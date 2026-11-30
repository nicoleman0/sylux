# Qualify and publish Sylux

Use the [Docker release
workflow](https://github.com/nicoleman0/sylux/actions/workflows/beta-release.yml) in
`nicoleman0/sylux`. A release starts with a successful first-attempt qualification of
the exact commit and version. The repository owner's separate `publish` dispatch on
`main` authorizes publication.

## Qualify

Select the intended release commit on `main` and use its full SHA. The workflow checks
that the branch points to that SHA when dispatched. Select `vX.Y.Z` for stable or
`vX.Y.Z-beta.N` for beta.

```sh
repo=nicoleman0/sylux
ref=main
commit='<full SHA of the current main commit>'
version='<new stable or beta version>'
gh workflow run beta-release.yml --repo "$repo" --ref "$ref" \
  -f operation=qualify -f version="$version" -f source_commit="$commit"
```

Record the qualification run ID and wait for success. Source checks, the four web
smoke shards and Docker packaging start independently. Installer, native package,
stopped-service recovery and stable upgrade/rollback start after Docker packaging. A
receipt is issued only when all applicable checks pass. It records the version,
commit, run, attempt, package artifact IDs, archive SHA-256 digests and both package
manifest SHA-256 digests. The artifacts have a seven-day retention period. If
qualification fails or the receipt or packages become unavailable, use a fresh
qualification dispatch.

## Rehearse from a pull request

Use the same-repository PR head branch as `ref` and its full head SHA as `commit`. Run
the qualification command above with an unused stable rehearsal version such as
`v99.0.0` so the populated upgrade and rollback run. Keep the branch on that commit
until both dry runs finish. A PR receipt can be rehearsed from its branch. Only a
`main` receipt can be published.

After the qualification succeeds, set `qualification` to that run's ID and run:

```sh
qualification='<qualification run ID>'
gh workflow run beta-release.yml --repo "$repo" --ref "$ref" \
  -f operation=rehearse -f version="$version" -f source_commit="$commit" \
  -f qualification_run="$qualification"
```

Check that the rehearsal verifies both archive digests and both manifests, and that
its package IDs and digests match the qualification receipt. The publish and registry
jobs should be skipped. Run the same command with a different valid version, for
example `v99.0.1`, keeping the same SHA and run ID. It should fail with `Qualification
receipt does not match the requested release.` before it downloads either package.
Both dispatches use read-only permissions for the rehearsal job.

Record the qualification and both rehearsal run links. Compare elapsed time, time to
the first upgrade result and job runner time with the v0.2.0 baseline.

```sh
rehearsal='<successful rehearsal run ID>'
python3 scripts/release-timings.py 46493935182 46501916406 "$qualification" "$rehearsal"
```

Note cache hits and runner image versions. Check that all four browser shards ran
and the installer, native, recovery and upgrade jobs started as soon as the package
was available. The v0.2.0 qualification took 43 minutes. Its release tag run
repeated packaging and qualification after approval. Inspect the dry promotion run
for package download and verification with zero repeated build or qualification jobs.
[v0.2.0 qualification](https://github.com/nicoleman0/sylux/actions/runs/46493935182) ·
[v0.2.0 tag run](https://github.com/nicoleman0/sylux/actions/runs/46501916406)

## Publish after approval

The repository owner runs the following after reviewing the successful qualification
and confirming its exact version and SHA. Use the qualification run ID from `main`.
Main can advance after qualification as long as the selected commit is still on it.

```sh
gh workflow run beta-release.yml --repo "$repo" --ref main \
  -f operation=publish -f version="$version" -f source_commit="$commit" \
  -f qualification_run="$qualification"
```

The workflow verifies the completed run and hashes the exact receipt and package
archives before extraction. It checks both package manifests and identities before
creating the GitHub tag or release. It creates a draft, checks the asset list, then
verifies the public downloads before updating GHCR and the configured Docker Hub
mirror. Stable releases update `latest`. Beta releases are GitHub prereleases and
update the `beta` image alias. Check the publication run and the public release assets
and image tags.

Use the dispatch to create the release tag. If a run leaves a tag, draft, public
release or partial registry update, inspect the last successful step and the remote
state before retrying. The workflow accepts an existing tag at the qualified SHA and
fails on a conflicting tag. A failed public download check returns the release to
draft. Resolve an existing release before retrying its creation.
