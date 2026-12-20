"""One explicit, per-user, verified update, supervised outside the install tree."""
from __future__ import annotations

import configparser
import ctypes
from ctypes import wintypes as W
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import sys
import time

FORMAT = "fici-stable-update-1"
FAMILY = "wadsxafc/lyrics-flowing/windows-x64"
ORIGIN = "https://github.com/wadsxafc/lyrics-flowing"
TOKEN = re.compile(r"[0-9a-f]{32}\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")
COMMIT = re.compile(r"[0-9a-f]{40}\Z")
VERSION = re.compile(r"(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}\Z")
REPARSE = 0x400
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 258


def need(value, msg):
    if not value:
        raise ValueError(msg)


def directory(p):
    st = p.lstat()
    need(stat.S_ISDIR(st.st_mode) and not (getattr(st, "st_file_attributes", 0) & REPARSE)
         and p.resolve(strict=True) == p, "Nonordinary updater directory")


def regular(p, max_bytes):
    st = p.lstat()
    need(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size <= max_bytes
         and not (getattr(st, "st_file_attributes", 0) & REPARSE), "Nonordinary updater file")
    return st


def text(p, max_bytes):
    regular(p, max_bytes)
    return p.read_text(encoding="utf-8-sig")


def ini(p, section, max_bytes=2048):
    parser = configparser.ConfigParser(interpolation=None, strict=True)
    parser.optionxform = str
    regular(p, max_bytes)
    raw = p.read_bytes()
    parser.read_string(raw.decode("utf-16" if raw.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"))
    return parser[section]


def digest(p, limit):
    regular(p, limit)
    with p.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def pe(p, size):
    st = regular(p, size)
    need(st.st_size == size, "Setup size differs")
    with p.open("rb") as f:
        h = f.read(64)
        need(len(h) == 64 and h[:2] == b"MZ", "Missing DOS header")
        offset = struct.unpack_from("<I", h, 60)[0]
        need(64 <= offset <= min(size - 6, 1024 * 1024), "PE header out of bounds")
        f.seek(offset)
        signature = f.read(6)
        need(signature in (b"PE\0\0\x4c\x01", b"PE\0\0\x64\x86"), "Not a Windows setup")


def receipt(root, version, commit, launcher_digest=None, read_registry=None, verify_engine=False):
    directory(root.parent)
    directory(root)
    src = ini(root / ".fici-install.ini", "Package", 8192)
    build = json.loads(text(root / "build-info.json", 65536))
    need(src["Version"] == version and src["Commit"] == commit and src["Family"] == FAMILY
         and build["version"] == version and build["commit"] == commit and build["arch"] == "win32-x64",
         "Installed identity is not the expected version")
    current_registry = read_registry()
    need(Path(current_registry["InstallLocation"]) == root and current_registry["DisplayVersion"] == version
         and current_registry["SourceCommit"] == commit and current_registry["ManagedFamily"] == FAMILY,
         "Windows did not register the expected exact install")
    ownership = root / ".fici-program-files.json"
    need(digest(ownership, 2 * 1024 * 1024) == src["PayloadSHA"], "Installed payload ownership mismatch")
    files = json.loads(text(ownership, 2 * 1024 * 1024))
    exe = root / "FloatingLyrics.exe"
    identity = files["files"]["FloatingLyrics.exe"]
    need(files["family"] == FAMILY and files["sourceCommit"] == commit and SHA.fullmatch(identity)
         and (launcher_digest is None or launcher_digest == identity)
         and digest(exe, 4 * 1024 * 1024) == identity, "Installed launcher is not the verified executable")
    if verify_engine:
        for f in (root / "engine", root / "engine" / "resources", root / "engine" / "resources" / "app"):
            directory(f)
        for leaf, limit in (("engine/FloatingLyrics.exe", 400 * 1024 * 1024),
                            ("engine/resources/app/main.js", 2 * 1024 * 1024),
                            ("engine/resources/app/package.json", 65536)):
            expected = files["files"][leaf]
            need(SHA.fullmatch(expected) and digest(root / leaf, limit) == expected, "Installed engine does not match its approved payload")
    return exe


class ShellInfo(ctypes.Structure):
    _fields_ = [
        ("cbSize", W.DWORD), ("fMask", W.ULONG), ("hwnd", W.HWND),
        ("lpVerb", W.LPCWSTR), ("lpFile", W.LPCWSTR), ("lpParameters", W.LPCWSTR),
        ("lpDirectory", W.LPCWSTR), ("nShow", ctypes.c_int), ("hInstApp", W.HINSTANCE),
        ("lpIDList", ctypes.c_void_p), ("lpClass", W.LPCWSTR), ("hkeyClass", W.HKEY),
        ("dwHotKey", W.DWORD), ("hIconOrMonitor", W.HANDLE), ("hProcess", W.HANDLE),
    ]


class Windows:
    def __init__(self):
        need(sys.platform == "win32", "Windows only")
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        shell = ctypes.WinDLL("shell32", use_last_error=True)
        ole = ctypes.WinDLL("ole32", use_last_error=True)
        ole.CoInitializeEx.argtypes = [ctypes.c_void_p, W.DWORD]
        ole.CoInitializeEx.restype = ctypes.c_long
        need(ole.CoInitializeEx(None, 2) in (0, 1), "Cannot initialize the normal STA Shell")
        self.ole = ole
        kernel.CreateMutexW.argtypes = [ctypes.c_void_p, W.BOOL, W.LPCWSTR]
        kernel.CreateMutexW.restype = W.HANDLE
        kernel.OpenProcess.argtypes = [W.DWORD, W.BOOL, W.DWORD]
        kernel.OpenProcess.restype = W.HANDLE
        kernel.WaitForSingleObject.argtypes = [W.HANDLE, W.DWORD]
        kernel.WaitForSingleObject.restype = W.DWORD
        kernel.GetExitCodeProcess.argtypes = [W.HANDLE, ctypes.POINTER(W.DWORD)]
        kernel.GetExitCodeProcess.restype = W.BOOL
        kernel.CloseHandle.argtypes = [W.HANDLE]
        kernel.CloseHandle.restype = W.BOOL
        shell.ShellExecuteExW.argtypes = [ctypes.POINTER(ShellInfo)]
        shell.ShellExecuteExW.restype = W.BOOL
        self.kernel = kernel
        self.shell = shell

    def supervisor_slot(self):
        ctypes.set_last_error(0)
        handle = self.kernel.CreateMutexW(None, False, r"Local\FiciFloatingLyrics_AppUpdateSupervisor")
        error = ctypes.get_last_error()
        if not handle or error == 183:
            self.close(handle)
            raise ctypes.WinError(error)
        return handle

    def parent(self, pid):
        handle = self.kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE only
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        return handle

    def done(self, handle):
        result = self.kernel.WaitForSingleObject(handle, 0)
        need(result in (WAIT_OBJECT_0, WAIT_TIMEOUT), "Cannot observe Windows process")
        return result == WAIT_OBJECT_0

    def exit_code(self, handle):
        code = W.DWORD()
        if not self.kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
            raise ctypes.WinError(ctypes.get_last_error())
        return code.value

    def launch(self, exe, params=None):
        info = ShellInfo()
        info.cbSize = ctypes.sizeof(info)
        # Normal Windows Shell / open. No zone, trust, prompts, elevation,
        # or security restrictions are disabled. Need an actual process handle.
        info.fMask = 0x00000040 | 0x00000100  # NOCLOSEPROCESS and NOASYNC
        info.lpVerb, info.lpFile, info.lpParameters = "open", str(exe), params
        info.lpDirectory, info.nShow = str(exe.parent), 1
        if not self.shell.ShellExecuteExW(ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        need(info.hProcess, "No native process acknowledgment")
        return info.hProcess

    def close(self, handle):
        if handle:
            self.kernel.CloseHandle(handle)

    def read_registry(self):
        import winreg
        key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\FiciFloatingLyrics"
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key, 0, winreg.KEY_READ) as opened:
            return {k: winreg.QueryValueEx(opened, k)[0] for k in
                    ("InstallLocation", "DisplayVersion", "SourceCommit", "ManagedFamily")}


def supervise(*, api, parent, installer, tx, expires, token, version, old_version, old_commit,
              old_launcher_sha, root, emit, clock=time.time, sleep=time.sleep):
    ready_commit = ""
    deadline = clock() + 12 * 60
    while not api.done(installer):
        if clock() >= deadline:
            return {"stage": "failed", "code": 1460}  # Do not kill or retry a native window.
        if not ready_commit and clock() < expires and not api.done(parent):
            try:
                r = ini(tx / "ready.ini", "Handoff")
                candidate = r["TargetCommit"]
                need(r["Token"] == token and r["TargetVersion"] == version and COMMIT.fullmatch(candidate), "Bad readiness receipt")
                ready_commit = candidate
                emit("ready", commit=ready_commit)
            except FileNotFoundError:
                pass
        sleep(0.12)
    code = api.exit_code(installer)
    # Neither ordinary Shell acknowledgment nor Setup exit by itself can
    # trigger a restart. Need an authorized cutover and a verified disk/ARP result.
    if not ready_commit:
        return {"stage": "failed", "code": code}
    try:
        grant = ini(tx / "proceed.ini", "Handoff")
    except FileNotFoundError:
        return {"stage": "failed", "code": code}
    need(grant["Token"] == token and grant["TargetCommit"] == ready_commit, "No application cutover grant")
    # If Setup failed while the old process was in shutdown, wait briefly
    # for that requested shutdown to settle before deciding whether to reopen.
    shutdown_deadline = clock() + 15
    while not api.done(parent):
        if clock() >= shutdown_deadline:
            return {"stage": "failed", "code": code}
        sleep(0.12)
    if code == 0:
        launcher = receipt(root, version, ready_commit, read_registry=api.read_registry, verify_engine=True)
        api.close(api.launch(launcher))
        return {"stage": "installed", "code": 0, "commit": ready_commit, "version": version}
    # The transaction may only restore the old app if the old owned install
    # still matches its preflight state. Never launch from an ambiguous backup.
    launcher = receipt(root, old_version, old_commit, old_launcher_sha, api.read_registry, verify_engine=True)
    api.close(api.launch(launcher))
    return {"stage": "restored", "code": code, "version": old_version}


def main(make_api=Windows):
    tx = Path(__file__).resolve().parent
    records = {}
    token = tx.name.removeprefix("handoff-")
    parent = installer = slot = api = None
    persist = False
    phase = "token"
    # Early startup reports only safe protocol fields. Do not write any file
    # until we have checked that the working directory is the app-owned cache.
    def emit(stage, **fields):
        row = dict(format=FORMAT, token=token, stage=stage, **fields)
        if persist:
            try:
                with (tx / "runner-trace.jsonl").open("a", encoding="ascii") as log:
                    log.write(json.dumps(row, separators=(",", ":")) + "\n")
            except OSError:
                pass
        try:
            print(json.dumps(row, separators=(",", ":")), flush=True)
        except OSError:
            pass  # Shell/Setup supervision cannot depend on the old app still running.

    try:
        need(TOKEN.fullmatch(token) and tx.name == "handoff-" + token, "Unexpected updater transaction")
        emit("python-imports-ok")
        phase = "known-folder-and-cwd"
        local = Path(os.environ["LOCALAPPDATA"])
        cache = local / "FloatingLyrics-UpdateCache"
        root = local / "Programs" / "FloatingLyrics"
        for directory_path in (local, cache, tx.parent, tx):
            directory(directory_path)
        need(tx.parent.parent == cache and Path.cwd() == tx, "Wrong native worker directory")
        need(Path(sys.executable).resolve(strict=True) == tx / "python.exe", "Wrong native worker executable")
        persist = True
        emit("working-directory-verified")
        phase = "request-ini"
        req = ini(tx / "request.ini", "Handoff")
        version, old_version, old_commit = req["TargetVersion"], req["OldVersion"], req["OldCommit"]
        target_sha, old_launcher_sha = req["TargetSHA256"], req["OldLauncherSHA256"]
        need(req["Format"] == FORMAT and req["Token"] == token and VERSION.fullmatch(version)
             and VERSION.fullmatch(old_version) and COMMIT.fullmatch(old_commit)
             and SHA.fullmatch(target_sha) and SHA.fullmatch(old_launcher_sha), "Unverified updater request")
        need(tuple(map(int, version.split("."))) > tuple(map(int, old_version.split("."))), "Not an upgrade")
        need(tx.parent == cache / ("v" + version + "-" + target_sha), "Unexpected package location")
        package = "FloatingLyrics-" + version + "-win64-Setup.exe"
        exe = tx.parent / package
        url = ORIGIN + "/releases/download/v" + version + "/" + package
        size, expires, pid = map(int, (req["TargetSize"], req["Expires"], req["ParentPid"]))
        need(128 <= size <= 300 * 1024 * 1024 and time.time() < expires <= time.time() + 130 and pid > 0, "Expired or malformed request")
        emit("request-validated")
        phase = "native-libraries"
        api = make_api()
        emit("runtime-ready")
        phase = "supervisor-slot"
        slot = api.supervisor_slot()
        emit("supervisor-slot-acquired")
        phase = "parent-process"
        parent = api.parent(pid)
        need(not api.done(parent), "The initiating application is no longer open")
        emit("parent-process-verified")
        phase = "previous-installed-receipt"
        receipt(root, old_version, old_commit, old_launcher_sha, api.read_registry)
        emit("previous-installation-verified")
        phase = "setup-pe-size-sha"
        pe(exe, size)
        need(digest(exe, size) == target_sha, "Installer bytes differ just before Windows handoff")
        emit("setup-bytes-verified")
        phase = "setup-zone"
        expected_zone = ("[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=" + url + "\r\n").encode("ascii")
        with open(str(exe) + ":Zone.Identifier", "rb") as zone:
            need(zone.read(2048) == expected_zone, "The Internet origin mark is missing or altered")
        need(not api.done(parent) and time.time() < expires, "The verified update request expired")
        phase = "normal-windows-shell"
        # /S affects this project's NSIS wizard only. The user's app-button
        # consent is already recorded; Windows retains its normal trust UI.
        emit("before-windows-shell", zone=3)
        installer = api.launch(exe, "/S /FiciUpdate=" + token)
        emit("windows-opened")
        phase = "setup-supervision"
        records = supervise(api=api, parent=parent, installer=installer, tx=tx, expires=expires,
                            token=token, version=version, old_version=old_version, old_commit=old_commit,
                            old_launcher_sha=old_launcher_sha, root=root, emit=emit)
    except (OSError, ValueError, KeyError, configparser.Error) as error:
        code = int(getattr(error, "winerror", 0) or 0)
        records = {"stage": "rejected" if code == 1223 else "failed", "code": code,
                   "type": type(error).__name__, "phase": phase}
    finally:
        if api:
            api.close(installer)
            api.close(parent)
            api.close(slot)
            api.ole.CoUninitialize()
        if records:
            terminal = dict(format=FORMAT, token=token, **records)
            if persist:
                try:
                    pending = tx / "runner-result-tmp.json"
                    with pending.open("x", encoding="ascii") as f:
                        json.dump(terminal, f, separators=(",", ":"))
                    pending.rename(tx / "runner-result.json")
                except OSError:
                    pass
            emit(**records)


if __name__ == "__main__":
    main()
