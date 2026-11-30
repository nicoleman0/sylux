#!/usr/bin/env python3
"""Bind release packages to a completed GitHub Actions qualification."""

import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlencode
from zipfile import BadZipFile, ZipFile

REPOSITORY = "nicoleman0/sylux"
WORKFLOW = ".github/workflows/beta-release.yml"
RECEIPT = "receipt.json"
SHA256 = r"[0-9a-f]{64}"
COMMIT = r"[0-9a-f]{40}"
ID = r"[1-9][0-9]*"
PACKAGES = {"docker": "sylux-release", "native": "sylux-native"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def package_record(artifact_id, archive_digest, manifest):
    require(matches(ID, artifact_id), "Invalid package artifact ID.")
    require(matches(SHA256, archive_digest), "Missing package archive SHA-256.")
    require(matches(SHA256, manifest), "Missing package manifest SHA-256.")
    return {"id": artifact_id, "archive_sha256": archive_digest, "manifest_sha256": manifest}


def write_receipt(args):
    receipt = {
        "schema": 1,
        "repository": REPOSITORY,
        "workflow": WORKFLOW,
        "run_id": args.run_id,
        "run_attempt": 1,
        "branch": args.branch,
        "source_commit": args.source,
        "version": args.version,
        "packages": {kind: package_record(*getattr(args, kind)) for kind in PACKAGES},
    }
    args.output.write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


def gh_api(path, *, output=subprocess.PIPE):
    return subprocess.run(
        ["gh", "api", "--hostname", "github.com", f"repos/{REPOSITORY}/actions/{path}"],
        check=True, stdout=output,
    ).stdout


def metadata(path):
    return json.loads(gh_api(path))


def qualification_run(args):
    run = metadata(f"runs/{args.run_id}")
    require(
        run["id"] == int(args.run_id)
        and run["event"] == "workflow_dispatch"
        and run["path"] == WORKFLOW
        and run["head_branch"] == args.branch
        and run["head_sha"] == args.source
        and run["repository"]["full_name"] == REPOSITORY
        and run["head_repository"]["full_name"] == REPOSITORY
        and run["repository"]["id"] == run["head_repository"]["id"],
        "Qualification run does not match the expected workflow, branch and source commit.",
    )
    require(
        run["run_attempt"] == 1 and run["status"] == "completed" and run["conclusion"] == "success",
        "Qualification must be a completed, successful first attempt.",
    )
    return run["repository"]["id"]


def artifact(args, repository_id, name, artifact_id, expected_digest=None):
    require(matches(ID, artifact_id), f"Invalid artifact ID for {name}.")
    entry = metadata(f"artifacts/{artifact_id}")
    run = entry["workflow_run"]
    require(
        entry["id"] == int(artifact_id)
        and entry["name"] == name
        and run["id"] == int(args.run_id)
        and run["repository_id"] == run["head_repository_id"] == repository_id
        and run["head_branch"] == args.branch
        and run["head_sha"] == args.source,
        f"Artifact {name} does not belong to the selected qualification run.",
    )
    expires_at = datetime.datetime.fromisoformat(entry["expires_at"])
    require(
        entry["expired"] is False and expires_at > datetime.datetime.now(datetime.UTC),
        f"Artifact {name} has expired.",
    )
    digest = entry["digest"]
    require(matches(f"sha256:{SHA256}", digest), f"Artifact {name} has no archive SHA-256.")
    digest = digest.removeprefix("sha256:")
    require(expected_digest in (None, digest), f"Artifact {name} digest differs from the receipt.")
    return digest


def unpack(artifact_id, digest, output, archive):
    # The artifact API digest covers the archive before extraction.
    with archive.open("wb") as stream:
        gh_api(f"artifacts/{artifact_id}/zip", output=stream)
    require(sha256(archive) == digest, f"Downloaded archive SHA-256 mismatch for artifact {artifact_id}.")
    output.mkdir()
    with ZipFile(archive) as package_zip:
        for entry in package_zip.infolist():
            name = entry.filename
            mode = stat.S_IFMT(entry.external_attr >> 16)
            require(
                matches(r"[A-Za-z0-9._-]+", name)
                and name not in {".", ".."}
                and mode in (0, stat.S_IFREG),
                "Release artifacts must contain only flat, regular files.",
            )
            with package_zip.open(entry) as source, (output / name).open("xb") as target:
                shutil.copyfileobj(source, target)


def fetch_receipt(args, repository_id, work, archive):
    name = f"sylux-qualification-{args.run_id}-1"
    candidates = metadata(f"runs/{args.run_id}/artifacts?{urlencode({'name': name})}")
    require(
        candidates["total_count"] == 1 and len(candidates["artifacts"]) == 1,
        "Expected one qualification receipt. Dispatch a fresh qualification if it is missing.",
    )
    artifact_id = str(candidates["artifacts"][0]["id"])
    digest = artifact(args, repository_id, name, artifact_id)
    unpack(artifact_id, digest, work / "receipt", archive)
    require({path.name for path in (work / "receipt").iterdir()} == {RECEIPT}, "Invalid receipt archive.")
    receipt = json.loads((work / "receipt" / RECEIPT).read_text(encoding="utf-8"))
    require(
        receipt["schema"] == 1
        and receipt["version"] == args.version
        and receipt["source_commit"] == args.source
        and receipt["branch"] == args.branch
        and receipt["run_id"] == args.run_id
        and receipt["run_attempt"] == 1
        and receipt["repository"] == REPOSITORY
        and receipt["workflow"] == WORKFLOW
        and set(receipt["packages"]) == set(PACKAGES),
        "Qualification receipt does not match the requested release.",
    )
    print(f"Verified qualification receipt {artifact_id}, archive SHA-256 {digest}")
    return receipt


def fetch_packages(args):
    repository_id = qualification_run(args)
    args.output.mkdir()
    with TemporaryDirectory(dir=args.output) as folder:
        work = Path(folder)
        archive = work / "artifact.zip"
        receipt = fetch_receipt(args, repository_id, work, archive)
        for kind, prefix in PACKAGES.items():
            record = receipt["packages"][kind]
            artifact_id, digest, manifest = (
                record["id"], record["archive_sha256"], record["manifest_sha256"]
            )
            package_record(artifact_id, digest, manifest)
            name = f"{prefix}-{args.run_id}-1"
            artifact(args, repository_id, name, artifact_id, digest)
            unpack(artifact_id, digest, args.output / kind, archive)
            print(f"Verified {kind} artifact {artifact_id}, archive SHA-256 {digest}, manifest SHA-256 {manifest}")
    (args.output / RECEIPT).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    write = commands.add_parser("write")
    for kind in PACKAGES:
        write.add_argument(f"--{kind}", nargs=3, required=True, metavar=("ID", "ARCHIVE_SHA256", "MANIFEST_SHA256"))
    fetch = commands.add_parser("fetch")
    for command in (write, fetch):
        command.add_argument("run_id")
        command.add_argument("branch")
        command.add_argument("source")
        command.add_argument("version")
        command.add_argument("output", type=Path)
    args = parser.parse_args()

    try:
        require(os.environ.get("GITHUB_REPOSITORY") == REPOSITORY, "Unexpected release repository.")
        require(matches(ID, args.run_id), "Expected the numeric qualification run ID.")
        require(matches(COMMIT, args.source), "Expected the full release source SHA.")
        if args.command == "write":
            require(os.environ.get("GITHUB_RUN_ATTEMPT") == "1", "Dispatch a fresh qualification.")
            write_receipt(args)
        else:
            fetch_packages(args)
    except (ValueError, OSError, KeyError, TypeError, BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(f"Release receipt: {error}")


if __name__ == "__main__":
    main()
