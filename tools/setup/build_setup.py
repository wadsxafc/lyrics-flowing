"""Build per-user Windows Setup from the checked v1.0.15 source ZIP."""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parent
VERSION = "1.0.15"
ELECTRON_VERSION = "37.10.3"
ELECTRON_SHA = "af69b8a4326432a8bf655eb23f808dcff02bcb2555cac9667e72e943f53542e4"
SETUP = f"FloatingLyrics-{VERSION}-win64-Setup.exe"
PREFIX = "FloatingLyrics/"
SAFE_SEGMENT = re.compile(r"[A-Za-z0-9_.! -]+")


def sha(path: Path) -> str:
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def safe_parts(name: str) -> tuple[str, ...]:
    fields = tuple(name.split("/"))
    if not all(SAFE_SEGMENT.fullmatch(s) and s not in {".", ".."} and not s.endswith((" ", ".")) for s in fields):
        raise ValueError(f"unsafe Windows component in {name!r}")
    return fields


def unpack(archive, target, expected_commit):
    rows, occupied, directories = {}, set(), set()
    with zipfile.ZipFile(archive) as z:
        info = json.loads(z.read(PREFIX + "build-info.json"))
        if (info.get("commit") != expected_commit or info.get("version") != VERSION or
                info.get("arch") != "win32-x64" or info.get("electron") != ELECTRON_VERSION or
                info.get("electron_archive_sha256") != ELECTRON_SHA):
            raise ValueError("app revision mismatch")
        manifest = json.loads(z.read(PREFIX + "engine/resources/app/package.json"))
        if manifest["license"] != "MIT" or manifest["version"] != VERSION:
            raise ValueError("app version or license mismatch")
        (target / "build-info.json").write_bytes(z.read(PREFIX + "build-info.json"))
        for member in z.infolist():
            if not member.filename.startswith(PREFIX + "engine/") or member.is_dir():
                continue
            name = member.filename[len(PREFIX):]
            parts = safe_parts(name)
            mode = member.external_attr >> 16
            if stat.S_ISLNK(mode) or name.casefold() in occupied:
                raise ValueError(f"unsupported symlink/duplicate: {name}")
            if member.file_size > 400_000_000:
                raise ValueError(f"unexpected large file: {name}")
            occupied.add(name.casefold())
            dst = target / "payload"
            dst = dst.joinpath(*parts)
            dst.parent.mkdir(parents=True, exist_ok=True)
            with z.open(member) as src, dst.open("xb") as out:
                shutil.copyfileobj(src, out)
            rows[name] = sha(dst)
            directories.update(str(PurePosixPath(*parts[:depth])) for depth in range(1, len(parts)))
    if not {"engine/FloatingLyrics.exe", "engine/resources/app/LICENSE", "engine/resources/app/main.js"} <= rows.keys():
        raise ValueError("required release payload missing")
    return rows, sorted(directories, key=lambda d: (d.count("/"), d))


def windows(path):
    return path.replace("/", "\\")


def macros(tmp: Path, rows, dirs):
    install = []
    for name in sorted(rows):
        parent = str(PurePosixPath(name).parent)
        # makensis uses native wildcard/path syntax for File on Windows;
        # unlike Icon, that compiler opcode does not accept forward slashes.
        local_source = Path("payload").joinpath(*PurePosixPath(name).parts)
        install.extend([f'SetOutPath "$INSTDIR\\{windows(parent)}"', 'IfErrors failed', f'File "{local_source}"', 'IfErrors failed'])
    (tmp / "payload-install.nsh").write_text("\n".join(install) + "\n", encoding="utf-8")
    remove = [f'Delete "$INSTDIR\\{windows(name)}"' for name in sorted(rows)]
    remove += [f'RMDir "$INSTDIR\\{windows(d)}"' for d in reversed(dirs)]
    (tmp / "payload-remove.nsh").write_text("\n".join(remove) + "\n", encoding="utf-8")
    checks = [f'!insertmacro RequirePlainDirectory "$INSTDIR\\{windows(d)}" unsafe' for d in dirs]
    (tmp / "payload-check-dirs.nsh").write_text("\n".join(checks) + "\n", encoding="utf-8")


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("archive", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--makensis", default="makensis")
    ap.add_argument("--expected-commit", required=True)
    ap.add_argument("--expected-sha256", required=True)
    args = ap.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.expected_commit):
        raise SystemExit("expected full lowercase Git revision")
    if not re.fullmatch(r"[0-9a-f]{64}", args.expected_sha256) or sha(args.archive) != args.expected_sha256:
        raise SystemExit("unexpected v1.0.15 app ZIP bytes")
    args.out.mkdir(parents=True, exist_ok=True)
    tool = shutil.which(args.makensis) or str(Path(args.makensis).resolve())
    with tempfile.TemporaryDirectory(prefix="fici-nsis-src-") as d:
        tmp = Path(d)
        for name in ("launcher.nsi", "installer.nsi", "upgrade.nsh"):
            # 3.10 on Windows otherwise treats BOM-less NSIS input as ACP.
            (tmp / name).write_text((HERE / name).read_text(encoding="utf-8-sig"), encoding="utf-8-sig")
        rows, dirs = unpack(args.archive, tmp, args.expected_commit)
        macros(tmp, rows, dirs)
        # The detached updater verifies the root launcher against the installed
        # ownership manifest, not the separate build/CI manifest.
        subprocess.run([tool, "launcher.nsi"], cwd=tmp, check=True)
        launcher = tmp / "FloatingLyrics.exe"
        with launcher.open("rb") as f:
            if f.read(2) != b"MZ":
                raise ValueError("compiled launcher is not a PE executable")
        launcher_sha = sha(launcher)
        ownership = tmp / ".fici-program-files.json"
        ownership_rows = {**rows, "FloatingLyrics.exe": launcher_sha}
        ownership.write_bytes((json.dumps({"family": "wadsxafc/lyrics-flowing/windows-x64", "sourceCommit": args.expected_commit, "files": ownership_rows}, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8"))
        own_sha = sha(ownership)
        define = "/D" if Path(tool).suffix.lower() == ".exe" else "-D"
        subprocess.run([tool, define+"APP_COMMIT="+args.expected_commit, define+"OWNERSHIP_SHA="+own_sha, "installer.nsi"], cwd=tmp, check=True)
        for f in (SETUP, "FloatingLyrics.exe"):
            assert (tmp / f).read_bytes()[:2] == b"MZ", f
        shutil.copyfile(tmp / SETUP, args.out / SETUP)
        rows[".fici-program-files.json"] = own_sha
        rows["FloatingLyrics.exe"] = launcher_sha
        rows["build-info.json"] = sha(tmp / "build-info.json")
        setup_digest = sha(args.out / SETUP)
        (args.out / "setup-sha256.txt").write_text(f"{setup_digest} *{SETUP}\n", encoding="ascii")
        (args.out / "engine-manifest.json").write_text(json.dumps({
            "appCommit": args.expected_commit, "archiveSHA256": args.expected_sha256,
            "files": rows, "setupSHA256": setup_digest,
        }, indent=2) + "\n", encoding="utf-8")
        print(f"{SETUP}: {len(rows)} installed file digests; sha256 {setup_digest}")


if __name__ == "__main__":
    main()
