#!/usr/bin/env python3
"""Exercise the promotion entry point against disposable GitHub API and bundle fixtures."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import unittest
from urllib.parse import quote
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent.parent
REPOSITORY = "nicoleman0/sylux"
WORKFLOW = ".github/workflows/beta-release.yml"
COMMIT = "a" * 40
REPO_ID = 1234
RUN = 101
RECEIPT, DOCKER, NATIVE = 201, 202, 203

# Every remote command in these tests ends here.
HOST = """#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shutil
import sys
from urllib.parse import quote

command = Path(sys.argv[0]).name
args = sys.argv[1:]
fixture = Path(os.environ["FIXTURE"])
with (fixture / "calls").open("a") as output:
    output.write(json.dumps([command, *args]) + "\\n")

if command == "git":
    if args == ["fetch", "--no-tags", "origin", "refs/heads/main"]:
        sys.exit(0)
    if args == ["merge-base", "--is-ancestor", os.environ["RELEASE_SOURCE"], "FETCH_HEAD"]:
        sys.exit(0)
    if args[:2] == ["ls-remote", "origin"]:
        tag = fixture / "tag"
        if tag.exists():
            print(tag.read_text() + "\\t" + args[2])
        sys.exit(0)
elif command == "curl" and "--output" in args:
    asset = Path(args[args.index("--output") + 1])
    shutil.copyfile(fixture / "public" / asset.name, asset)
    if (fixture / "bad-public").exists() and asset.name == "image-id.txt":
        asset.write_text("corrupted")
    sys.exit(0)
elif command == "gh":
    if args[:3] == ["api", "--hostname", "github.com"] and len(args) == 4:
        prefix = "repos/nicoleman0/sylux/actions/"
        assert args[3].startswith(prefix)
        response = fixture / quote(args[3][len(prefix):], safe="")
        if response.exists():
            sys.stdout.buffer.write(response.read_bytes())
            sys.exit(0)
        sys.exit("Fixture API: artifact unavailable")
    if args[:4] == ["api", "repos/nicoleman0/sylux/git/refs", "--method", "POST"]:
        assert args[4:] == [
            "--raw-field", "ref=refs/tags/" + os.environ["RELEASE_VERSION"],
            "--raw-field", "sha=" + os.environ["RELEASE_SOURCE"],
        ]
        (fixture / "tag").write_text(os.environ["RELEASE_SOURCE"])
        sys.exit(0)
    if args[:2] == ["release", "create"]:
        public = fixture / "public"
        public.mkdir()
        assert "--verify-tag" in args and "--draft" in args
        assert ("--prerelease" in args) == ("-beta." in args[2])
        for asset in args[3:args.index("--verify-tag")]:
            shutil.copy(asset, public)
        sys.exit(0)
    if args[:2] == ["release", "view"]:
        print(json.dumps({"assets": [
            {"name": p.name, "size": p.stat().st_size} for p in (fixture / "public").iterdir()
        ]}))
        sys.exit(0)
    if args[:2] == ["release", "edit"]:
        sys.exit(0)
sys.exit("Unexpected fixture command: " + repr(sys.argv))
"""


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


class PromotionTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        host = self.root / "host"
        host.write_text(HOST)
        host.chmod(0o755)
        for name in ("gh", "git", "curl"):
            (self.root / name).symlink_to(host)
        self.env = {
            **os.environ,
            "FIXTURE": str(self.root),
            "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
            "RUNNER_TEMP": str(self.root),
            "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_REPOSITORY": REPOSITORY,
            "GITHUB_ACTOR": "nicoleman0",
            "GITHUB_TRIGGERING_ACTOR": "nicoleman0",
            "GITHUB_SHA": COMMIT,
            "GITHUB_RUN_ATTEMPT": "1",
            "GITHUB_OUTPUT": str(self.root / "output"),
            "GITHUB_STEP_SUMMARY": str(self.root / "summary"),
            "RELEASE_SOURCE": COMMIT,
            "QUALIFICATION_RUN": str(RUN),
        }

    def response(self, path):
        return self.root / quote(path, safe="")

    def store(self, path, value):
        self.response(path).write_text(json.dumps(value))

    def change(self, endpoint, **fields):
        old = json.loads(self.response(endpoint).read_text())
        self.store(endpoint, {**old, **fields})
        return old

    def artifact(self, artifact_id, name, files, branch):
        archive = self.response(f"artifacts/{artifact_id}/zip")
        with ZipFile(archive, "w") as bundle:
            for path in files:
                bundle.write(path, path.name)
        checksum = digest(archive)
        self.store(f"artifacts/{artifact_id}", {
            "id": artifact_id, "name": name, "digest": "sha256:" + checksum,
            "expired": False, "expires_at": "2099-01-01T00:00:00Z",
            "workflow_run": {
                "id": RUN, "head_sha": COMMIT, "head_branch": branch,
                "repository_id": REPO_ID, "head_repository_id": REPO_ID,
            },
        })
        return checksum

    def manifest(self, directory, name):
        manifest = directory / name
        manifest.write_text("".join(f"{digest(file)}  {file.name}\n" for file in sorted(directory.iterdir())))
        return digest(manifest)

    def qualify(self, version="v9.1.0", branch="review/syl-141"):
        self.env.update(RELEASE_VERSION=version, GITHUB_REF=f"refs/heads/{branch}")
        repository = {"full_name": REPOSITORY, "id": REPO_ID}
        self.store(f"runs/{RUN}", {
            "id": RUN, "event": "workflow_dispatch", "path": WORKFLOW,
            "repository": repository, "head_repository": repository, "head_branch": branch,
            "head_sha": COMMIT, "run_attempt": 1, "status": "completed", "conclusion": "success",
        })
        image = "sha256:" + "c" * 64
        metadata = {
            "version": version, "source_commit": COMMIT, "platform": "linux/amd64",
            "source_url": f"https://github.com/{REPOSITORY}/tree/{COMMIT}", "image_id": image,
        }

        docker = self.root / "docker"
        docker.mkdir()
        for name in ("compose.yaml", "docker-beta.md", "env.example", "sylux-image.tar.gz", "install-sylux.sh"):
            (docker / name).write_text("fixture\n")
        (docker / "image-id.txt").write_text(image + "\n")
        (docker / "release.json").write_text(json.dumps(metadata))
        docker_manifest = self.manifest(docker, "SHA256SUMS")
        docker_digest = self.artifact(DOCKER, f"sylux-release-{RUN}-1", docker.iterdir(), branch)

        native = self.root / "native"
        payload = self.root / "payload"
        native.mkdir()
        (payload / "third-party/module").mkdir(parents=True)
        (payload / "third-party/module/LICENSE").write_text("fixture\n")
        (payload / "third-party/index.json").write_text("{}\n")
        (payload / "LICENSE").write_text("fixture\n")
        (payload / "native-release.json").write_text(json.dumps(metadata))
        binary = payload / "sylux"
        binary.write_bytes(b"\x7fELF\x02\x01" + b"\0" * 12 + b"\x3e\0")
        binary.chmod(0o755)
        with tarfile.open(native / f"sylux-{version}-linux-amd64.tar.gz", "w:gz") as archive:
            for path in payload.iterdir():
                archive.add(path, arcname=path.name)
        (native / "install-sylux-lxc.sh").write_text("fixture\n")
        native_manifest = self.manifest(native, "SHA256SUMS-native")
        native_digest = self.artifact(NATIVE, f"sylux-native-{RUN}-1", native.iterdir(), branch)

        self.receipt = self.root / "receipt.json"
        subprocess.run([
            "python3", "scripts/release-receipt.py", "write", str(RUN), branch, COMMIT, version,
            str(self.receipt),
            "--docker", str(DOCKER), docker_digest, docker_manifest,
            "--native", str(NATIVE), native_digest, native_manifest,
        ], cwd=ROOT, env=self.env, check=True)
        self.receipt_name = f"sylux-qualification-{RUN}-1"
        self.artifact(RECEIPT, self.receipt_name, [self.receipt], branch)
        self.store(f"runs/{RUN}/artifacts?name={self.receipt_name}", {
            "total_count": 1, "artifacts": [{"id": RECEIPT}],
        })

    def promote(self, mode="rehearse", **overrides):
        return subprocess.run(
            ["bash", "scripts/promote-release.sh", mode], cwd=ROOT,
            env={**self.env, **overrides}, capture_output=True, text=True,
        )

    def calls(self):
        log = self.root / "calls"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def rejected(self, reason, mode="rehearse", **overrides):
        result = self.promote(mode, **overrides)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(reason, result.stderr, result.stdout + result.stderr)
        self.assertTrue(all(call[1] != "release" and "--method" not in call for call in self.calls()), self.calls())

    def test_stable_dry_promotion(self):
        self.qualify()
        result = self.promote()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Dry promotion verified 11 assets", result.stdout)
        self.assertIn("Registry alias: latest", result.stdout)
        self.assertTrue(all(call[:4] == ["gh", "api", "--hostname", "github.com"] for call in self.calls()))

    def test_beta_dry_promotion(self):
        self.qualify("v9.1.0-beta.3")
        result = self.promote()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Registry alias: beta", result.stdout)
        self.assertFalse((self.root / "tag").exists())

    def test_wrong_release_stops_at_receipt_before_package_downloads(self):
        self.qualify()
        self.rejected("receipt does not match", RELEASE_VERSION="v9.1.1")
        self.assertFalse(any(call[-1].endswith(f"/{DOCKER}/zip") for call in self.calls()))

    def test_missing_receipt_stops_before_package_downloads(self):
        self.qualify()
        self.store(f"runs/{RUN}/artifacts?name={self.receipt_name}", {
            "total_count": 0, "artifacts": [],
        })
        self.rejected("Expected one qualification receipt")
        self.assertFalse(any(call[-1].endswith("/zip") for call in self.calls()))

    def test_wrong_source_and_unsuccessful_runs(self):
        self.qualify()
        for fields, reason in [
            ({"head_sha": "b" * 40}, "does not match"),
            ({"path": ".github/workflows/other.yml"}, "does not match"),
            ({"head_branch": "other-branch"}, "does not match"),
            ({"head_repository": {"full_name": "other/sylux", "id": REPO_ID}}, "does not match"),
            ({"conclusion": "failure"}, "successful first attempt"),
            ({"run_attempt": 2}, "successful first attempt"),
        ]:
            with self.subTest(fields=fields):
                path = f"runs/{RUN}"
                original = self.change(path, **fields)
                self.rejected(reason)
                self.store(path, original)

    def test_unavailable_expired_swapped_and_mismatched_artifacts(self):
        self.qualify()
        for fields, reason in [
            ({"expired": True}, "has expired"),
            ({"expires_at": "2000-01-01T00:00:00Z"}, "has expired"),
            ({"workflow_run": {"id": RUN + 1}}, "does not belong"),
            ({"digest": "sha256:" + "0" * 64}, "digest differs from the receipt"),
        ]:
            with self.subTest(fields=fields):
                path = f"artifacts/{DOCKER}"
                original = self.change(path, **fields)
                self.rejected(reason)
                self.store(path, original)
        self.response(f"artifacts/{DOCKER}").unlink()
        self.rejected("artifact unavailable")

    def test_corrupt_archive_and_unqualified_manifest_stop_publication(self):
        self.qualify(branch="main")
        archive = self.response(f"artifacts/{NATIVE}/zip")
        original = archive.read_bytes()
        archive.write_bytes(original + b"corruption")
        self.rejected("Downloaded archive SHA-256 mismatch", mode="publish")
        archive.write_bytes(original)
        receipt = json.loads(self.receipt.read_text())
        receipt["packages"]["native"]["manifest_sha256"] = "0" * 64
        self.receipt.write_text(json.dumps(receipt))
        self.artifact(RECEIPT, self.receipt_name, [self.receipt], "main")
        self.rejected("native asset checksum", mode="publish")

    def test_publish_requires_owner_on_main_and_exact_tag(self):
        self.qualify(branch="main")
        self.rejected("repository owner must dispatch", mode="publish", GITHUB_TRIGGERING_ACTOR="other")
        self.rejected("repository owner must dispatch", mode="publish", GITHUB_REF="refs/heads/review")
        (self.root / "tag").write_text("b" * 40)
        self.rejected("remote tag does not point", mode="publish")

    def test_publish_uses_qualified_source_even_if_main_advanced(self):
        self.qualify(branch="main")
        result = self.promote("publish", GITHUB_SHA="b" * 40)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((self.root / "tag").read_text(), COMMIT)
        self.assertTrue((self.root / "output").read_text().startswith("docker-manifest="))
        self.assertEqual(self.calls()[-1], ["gh", "release", "edit", "v9.1.0", "--latest"])

    def test_failed_public_download_redrafts_release(self):
        self.qualify("v9.1.0-beta.3", "main")
        (self.root / "bad-public").touch()
        result = self.promote("publish")
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("release checksum", result.stderr)
        self.assertFalse((self.root / "output").exists())
        self.assertEqual(self.calls()[-1], ["gh", "release", "edit", "v9.1.0-beta.3", "--draft"])


if __name__ == "__main__":
    unittest.main()
