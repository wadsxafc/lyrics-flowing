"""Build per-user Windows Setup using only the byte-verified v1.0.13 Release ZIP."""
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
EXPECTED_COMMIT = "c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc"
EXPECTED_SHA = "885d1bcab26cad4ccc7203e0beb51c7b4a4e6911bdce537e89d64925539250e1"
EXPECTED_BYTES = 141688369
SETUP = "FloatingLyrics-1.0.13-win64-Setup.exe"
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


def unpack(archive, target):
    rows, occupied, directories = {}, set(), set()
    with zipfile.ZipFile(archive) as z:
        info = json.loads(z.read(PREFIX + "build-info.json"))
        if info["commit"] != EXPECTED_COMMIT or info["version"] != "1.0.13":
            raise ValueError("app revision mismatch")
        manifest = json.loads(z.read(PREFIX + "engine/resources/app/package.json"))
        if manifest["license"] != "MIT" or manifest["version"] != "1.0.13":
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
        install.extend([f'SetOutPath "$INSTDIR\\{windows(parent)}"', f'File "{local_source}"'])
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
    args = ap.parse_args()
    if args.archive.stat().st_size != EXPECTED_BYTES or sha(args.archive) != EXPECTED_SHA:
        raise SystemExit("unexpected v1.0.13 reference ZIP bytes")
    args.out.mkdir(parents=True, exist_ok=True)
    tool = shutil.which(args.makensis) or str(Path(args.makensis).resolve())
    with tempfile.TemporaryDirectory(prefix="fici-nsis-src-") as d:
        tmp = Path(d)
        for name in ("launcher.nsi", "installer.nsi"):
            # 3.10 on Windows otherwise treats BOM-less NSIS input as ACP.
            (tmp / name).write_text((HERE / name).read_text(encoding="utf-8-sig"), encoding="utf-8-sig")
        rows, dirs = unpack(args.archive, tmp)
        macros(tmp, rows, dirs)
        subprocess.run([tool, "launcher.nsi"], cwd=tmp, check=True)
        subprocess.run([tool, "installer.nsi"], cwd=tmp, check=True)
        for f in (SETUP, "FloatingLyrics.exe"):
            assert (tmp / f).read_bytes()[:2] == b"MZ", f
        shutil.copyfile(tmp / SETUP, args.out / SETUP)
        rows["FloatingLyrics.exe"] = sha(tmp / "FloatingLyrics.exe")
        rows["build-info.json"] = sha(tmp / "build-info.json")
        setup_digest = sha(args.out / SETUP)
        (args.out / "setup-sha256.txt").write_text(f"{setup_digest} *{SETUP}\n", encoding="ascii")
        (args.out / "engine-manifest.json").write_text(json.dumps({
            "appCommit": EXPECTED_COMMIT, "archiveSHA256": EXPECTED_SHA,
            "files": rows, "setupSHA256": setup_digest,
        }, indent=2) + "\n", encoding="utf-8")
        print(f"{SETUP}: {len(rows)} installed file digests; sha256 {setup_digest}")


if __name__ == "__main__":
    main()
