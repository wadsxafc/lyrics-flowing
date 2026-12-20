import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SETUP = Path(__file__).resolve().parents[1] / "tools/setup"
spec = importlib.util.spec_from_file_location(
    "publish_verified_release", SETUP / "publish_verified_release.py"
)
R = importlib.util.module_from_spec(spec)
spec.loader.exec_module(R)
COMMIT = "1234567890abcdef1234567890abcdef12345678"


class GateTests(unittest.TestCase):
    def test_manual_stable_switch_cannot_target_a_newer_preview_install_or_its_profile(self):
        # The Preview's Windows version may be numerically higher than the
        # stable release. The real generated NSIS templates must never apply
        # their version/ownership check to the other channel's program root.
        with patch.object(sys, "path", [str(SETUP), *sys.path]):
            preview = __import__("build_manual_preview")
        with tempfile.TemporaryDirectory() as tmp:
            here = Path(tmp)
            preview.render_templates(here)
            for folder, program, registry, profile, family, version in (
                (SETUP, "FloatingLyrics", "FiciFloatingLyrics",
                 "FloatingLyrics-Branch-20261219", "windows-x64", "1.0.15"),
                (here, "FloatingLyrics-Preview", "FiciFloatingLyricsPreview",
                 "FloatingLyrics-Preview", "windows-preview-x64", "1.0.18"),
            ):
                installer = (folder / "installer.nsi").read_text(encoding="utf-8-sig")
                launcher = (folder / "launcher.nsi").read_text(encoding="utf-8-sig")
                upgrade = (folder / "upgrade.nsh").read_text(encoding="utf-8-sig")
                self.assertIn(f'!define APPROOT "$LOCALAPPDATA\\Programs\\{program}"', installer)
                self.assertIn(f'\\Uninstall\\{registry}"', installer)
                self.assertIn(f'"$LOCALAPPDATA\\{profile}"', launcher)
                self.assertIn(f'!define FAMILY "wadsxafc/lyrics-flowing/{family}"', upgrade)
                self.assertIn(f'VIProductVersion "{version}.0"', installer)
                self.assertIn(f'VIProductVersion "{version}.0"', launcher)
                self.assertIn("RequestExecutionLevel user", installer)
                self.assertIn("RequestExecutionLevel user", launcher)

    def test_production_tag_only(self):
        env = {"GITHUB_ACTIONS": "true", "RUNNER_ENVIRONMENT": "github-hosted", "GITHUB_REPOSITORY": R.REPO,
               "GITHUB_REPOSITORY_ID": str(R.REPO_ID), "GITHUB_EVENT_NAME": "push", "GITHUB_REF": R.REF}
        event = {"ref": R.REF, "created": True, "deleted": False}
        self.assertEqual(R.gate_invocation(env, event, COMMIT), COMMIT)
        cases = [(dict(env, GITHUB_REPOSITORY="someone/other"), event),
                 (dict(env, GITHUB_REF="refs/heads/candidate/verified-updater"), event),
                 (dict(env, RUNNER_ENVIRONMENT="self-hosted"), event),
                 (env, dict(event, created=False)), (env, dict(event, deleted=True))]
        for e, p in cases:
            with self.subTest(e=e, p=p), self.assertRaises(R.GateError):
                R.gate_invocation(e, p, COMMIT)

    def test_tag_requires_current_main_and_accepts_a_single_annotation(self):
        def query(path):
            if "git/tags/" in path:
                return {"tag": R.TAG, "object": {"type": "commit", "sha": COMMIT}}
            if "/git/ref/tags/" in path:
                return {"object": {"type": "tag", "sha": "1" * 40}}
            return {"object": {"type": "commit", "sha": COMMIT}}
        R.tag_matches_main(query, COMMIT)
        with self.assertRaises(R.GateError):
            R.tag_matches_main(query, "2" * 40)

    def test_only_complete_native_run_and_its_own_artifact(self):
        run = {"head_sha": COMMIT, "head_branch": R.BRANCH, "event": "push", "status": "completed",
               "conclusion": "success", "head_repository": {"full_name": R.REPO}, "id": 71}
        artifact = {"name": R.ARTIFACT, "expired": False, "id": 88, "size_in_bytes": 101100000,
                    "digest": "sha256:" + "d" * 64,
                    "workflow_run": {"id": 71, "head_sha": COMMIT, "head_branch": R.BRANCH,
                                     "repository_id": R.REPO_ID, "head_repository_id": R.REPO_ID}}
        steps = [{"name": step, "conclusion": "success"} for step in R.WIN_STEPS]
        def query(path):
            if "/artifacts?" in path:
                return {"artifacts": [artifact]}
            if "/jobs?" in path:
                return {"jobs": [{"name": "verify", "steps": steps, "conclusion": "success"}]}
            return {"workflow_runs": [run]}
        self.assertEqual(R.select_checked_run(query, COMMIT), (71, artifact))
        for bucket, key, info in [(run, "head_sha", "f" * 40), (run, "conclusion", "failure"),
                                  (steps[-2], "conclusion", "skipped"),
                                  (artifact, "expired", True), (artifact, "digest", None),
                                  (artifact["workflow_run"], "head_sha", "c" * 40)]:
            old = bucket[key]
            bucket[key] = info
            with self.assertRaises(R.GateError):
                R.select_checked_run(query, COMMIT)
            bucket[key] = old

    def test_zip_byte_shape_identity_and_sidecar(self):
        raw = bytearray(270)
        raw[:2] = b"MZ"
        raw[60:64] = (128).to_bytes(4, "little")
        raw[128:134] = b"PE\x00\x00\x4c\x01"
        for flaw in (None, "outer digest", "extra entry", "wrong source", "bad checksum", "wrong format"):
            with self.subTest(flaw=flaw), tempfile.TemporaryDirectory() as tmp:
                folder = Path(tmp)
                scratch = folder / R.EXE
                scratch.write_bytes(raw if flaw != "wrong format" else b"Not Windows")
                inner_digest = R.checksum(scratch)
                archive = folder / "artifact.zip"
                dest = folder / "out"
                dest.mkdir()
                with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED) as zipper:
                    zipper.write(scratch, R.EXE)
                    zipper.writestr(R.SUMS, f"{inner_digest if flaw != 'bad checksum' else '4' * 64} *{R.EXE}\n")
                    zipper.writestr(R.MANIFEST, json.dumps({
                        "appCommit": COMMIT if flaw != "wrong source" else "5" * 40,
                        "setupSHA256": inner_digest,
                    }))
                    if flaw == "extra entry":
                        zipper.writestr("FloatingLyrics-1.0.16-win64-Setup.exe", "synthetic fixture, not release")
                desc = {"size_in_bytes": archive.stat().st_size,
                        "digest": "sha256:" + (R.checksum(archive) if flaw != "outer digest" else "6" * 64)}
                if flaw:
                    with self.assertRaises(R.GateError):
                        R.extract_verified(archive, dest, desc, COMMIT)
                else:
                    out = R.extract_verified(archive, dest, desc, COMMIT)
                    self.assertEqual(set(out), {R.EXE, R.SUMS})
                    self.assertEqual((dest / R.EXE).read_bytes(), raw)

    def test_any_same_tag_is_protected_even_if_draft(self):
        for draft in (True, False):
            with self.assertRaisesRegex(R.GateError, "Nothing was overwritten"):
                R.no_existing_release(lambda _: [{"tag_name": R.TAG, "draft": draft}])

    def test_only_both_gitHub_verified_assets_unlock_publication(self):
        expected = {R.EXE: (1000, "sha256:" + "a" * 64), R.SUMS: (105, "sha256:" + "b" * 64)}
        a = {"name": R.EXE, "size": 1000, "digest": expected[R.EXE][1], "state": "uploaded"}
        b = {"name": R.SUMS, "size": 105, "digest": expected[R.SUMS][1], "state": "uploaded"}
        self.assertFalse(R.assets_ready({"assets": [a]}, expected))
        self.assertFalse(R.assets_ready({"assets": [a, dict(b, digest=None)]}, expected))
        self.assertTrue(R.assets_ready({"assets": [a, b]}, expected))
        for altered in (dict(b, size=106), dict(b, digest="sha256:" + "c" * 64), dict(b, name="different.exe")):
            with self.assertRaises(R.GateError):
                R.assets_ready({"assets": [a, altered]}, expected)


if __name__ == "__main__":
    unittest.main()
