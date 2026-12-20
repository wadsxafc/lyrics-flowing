import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from backend.stable_install_runner import FAMILY, supervise

OLD = "a" * 40
NEW = "b" * 40
TOKEN = "e" * 32


def write_ini(path, **values):
    path.write_text("[Handoff]\n" + "\n".join(k + "=" + v for k, v in values.items()), encoding="ascii")


class Trial:
    def __init__(self, tx, root, os_result=0, approved=True, prepared=True, confirmed=True):
        self.now = 0
        self.tx, self.root, self.code = tx, root, os_result
        self.approved, self.prepared, self.confirmed = approved, prepared, confirmed
        self.shutdown = False
        self.events = []
        self.opens = []
        self.identity = {}
        self.base_sha = self.program("1.0.15", OLD)

    def program(self, version, commit, registry_matches=True):
        self.root.mkdir(parents=True, exist_ok=True)
        exe = self.root / "FloatingLyrics.exe"
        exe.write_bytes(b"MZ simulation file for " + version.encode("ascii"))
        digest = hashlib.sha256(exe.read_bytes()).hexdigest()
        files = {"FloatingLyrics.exe": digest}
        for leaf in ("engine/FloatingLyrics.exe", "engine/resources/app/main.js", "engine/resources/app/package.json"):
            file = self.root / leaf
            file.parent.mkdir(parents=True, exist_ok=True)
            data = (leaf + version).encode()
            file.write_bytes(data)
            files[leaf] = hashlib.sha256(data).hexdigest()
        ownership = json.dumps(dict(family=FAMILY, sourceCommit=commit, files=files)).encode()
        (self.root / ".fici-program-files.json").write_bytes(ownership)
        ini = "[Package]\nVersion={}\nCommit={}\nFamily={}\nPayloadSHA={}\n".format(
            version, commit, FAMILY, hashlib.sha256(ownership).hexdigest())
        (self.root / ".fici-install.ini").write_bytes(ini.encode("utf-16"))
        (self.root / "build-info.json").write_text(json.dumps(dict(version=version, commit=commit, arch="win32-x64")))
        self.identity = dict(InstallLocation=str(self.root), DisplayVersion=version,
                             SourceCommit=commit if registry_matches else OLD, ManagedFamily=FAMILY)
        return digest

    def read_registry(self):
        return self.identity.copy()

    def clock(self):
        return self.now

    def sleep(self, increment):
        self.now += increment
        if self.confirmed and self.prepared and self.code == 0 and self.now >= .7:
            self.program("1.0.16", NEW)
        elif self.prepared and self.code == 0 and self.now >= .7:
            self.program("1.0.16", NEW, registry_matches=False)
        if self.prepared and self.now >= .24 and not (self.tx / "ready.ini").exists():
            write_ini(self.tx / "ready.ini", Token=TOKEN, TargetVersion="1.0.16", TargetCommit=NEW)

    def emit(self, stage, **values):
        self.events.append(stage)
        if stage == "ready" and self.approved:
            write_ini(self.tx / "proceed.ini", Token=TOKEN, TargetCommit=values["commit"])
            self.shutdown = True

    def done(self, handle):
        return self.shutdown if handle == "old" else self.now > .8

    def exit_code(self, handle):
        assert handle == "setup"
        return self.code

    def close(self, handle):
        assert handle == "new"

    def launch(self, launcher):
        self.opens.append((launcher, self.identity["DisplayVersion"], self.now))
        return "new"

    def run(self, expires=60):
        return supervise(api=self, parent="old", installer="setup", tx=self.tx,
                         expires=expires, token=TOKEN, version="1.0.16", old_version="1.0.15",
                         old_commit=OLD, old_launcher_sha=self.base_sha,
                         root=self.root, emit=self.emit, clock=self.clock, sleep=self.sleep)


class NativeSequenceTests(unittest.TestCase):
    def task(self, **opts):
        stack = tempfile.TemporaryDirectory()
        self.addCleanup(stack.cleanup)
        p = Path(stack.name)
        t = p / "handoff"
        t.mkdir()
        return Trial(t, p/"Programs"/"FloatingLyrics", **opts)

    def test_upgrade_only_reopens_verified_registration_after_exit(self):
        trial = self.task()
        outcome = trial.run()
        self.assertEqual(outcome["stage"], "installed")
        self.assertEqual(trial.events, ["ready"])
        self.assertEqual(trial.opens[0][1], "1.0.16")
        self.assertGreater(trial.opens[0][2], .8)

    def test_cancel_or_no_prepared_receipt_keeps_old_app_untouched(self):
        trial = self.task(os_result=1223, prepared=False)
        self.assertEqual(trial.run()["code"], 1223)
        self.assertFalse(trial.shutdown)
        self.assertEqual(trial.opens, [])

    def test_without_authorization_to_release_the_old_session_no_restart(self):
        trial = self.task(approved=False)
        self.assertEqual(trial.run()["stage"], "failed")
        self.assertFalse(trial.shutdown)
        self.assertEqual(trial.opens, [])
        trial = self.task()
        self.assertEqual(trial.run(expires=.1)["stage"], "failed")
        self.assertEqual(trial.opens, [])

    def test_transaction_failure_reopens_only_the_proven_old_version(self):
        trial = self.task(os_result=1603)
        self.assertEqual(trial.run()["stage"], "restored")
        self.assertEqual(trial.opens[0][1], "1.0.15")

    def test_mismatched_installed_identity_never_starts_a_new_process(self):
        trial = self.task(confirmed=False)
        with self.assertRaisesRegex(ValueError, "not register"):
            trial.run()
        self.assertEqual(trial.opens, [])
