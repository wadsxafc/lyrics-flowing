"""Build a side-by-side manual Windows preview from the pinned source ZIP."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

import build_setup as nsis

CHANNEL = "manual-preview"
PREVIEW_REVISION = 4
INSTALL_VERSION = f"1.0.{14+PREVIEW_REVISION}"
TAG = f"v{nsis.VERSION}-preview.{PREVIEW_REVISION}"
SETUP = f"FloatingLyrics-{nsis.VERSION}-Preview{PREVIEW_REVISION}-win64-Setup.exe"
SUM = "preview-sha256.txt"
MANIFEST = "preview-build.json"
ORIGIN = "https://github.com/wadsxafc/lyrics-flowing"
FAMILY = "wadsxafc/lyrics-flowing/windows-preview-x64"
PROGRAM = "FloatingLyrics-Preview"
PROFILE = "FloatingLyrics-Preview"
START_GROUP = "浮词（预览版）"
REG = "FiciFloatingLyricsPreview"
GUARD = "FiciFloatingLyricsPreview_InstalledSession"
TRANSACTION = "FiciFloatingLyricsPreview_SetupTransaction"


def replace(source, old, new):
    if source.count(old) != 1:
        raise ValueError(f"the reviewed NSIS template has changed: {old}")
    return source.replace(old, new)


def render_templates(tmp):
    sources = {name: (nsis.HERE / name).read_text(encoding="utf-8-sig")
               for name in ("launcher.nsi", "installer.nsi", "upgrade.nsh")}
    for name in sources:
        # Keep the original lock checks, against Preview instead of stable.
        sources[name] = replace(sources[name], '"Local\\FiciFloatingLyrics_InstalledSession"',
                                '"Local\\' + GUARD + '"')
    for name in "installer.nsi", "upgrade.nsh":
        sources[name] = replace(sources[name], '"Local\\FiciFloatingLyrics_SetupTransaction"',
                                '"Local\\' + TRANSACTION + '"')
    launcher = sources["launcher.nsi"]
    launcher = replace(launcher, 'Name "浮词"', 'Name "' + START_GROUP + '"')
    launcher = replace(launcher, ' "ProductName" "浮词"', ' "ProductName" "' + START_GROUP + '"')
    launcher = replace(launcher, '"$LOCALAPPDATA\\FloatingLyrics-Branch-20261219"', '"$LOCALAPPDATA\\' + PROFILE + '"')
    launcher = replace(launcher, 'VIProductVersion "1.0.15.0"', 'VIProductVersion "' + INSTALL_VERSION + '.0"')
    for label in "FileVersion", "ProductVersion":
        launcher = replace(launcher, ' "' + label + '" "1.0.15"', ' "' + label + '" "' + INSTALL_VERSION + '"')
    sources["launcher.nsi"] = launcher
    installer = sources["installer.nsi"]
    installer = replace(installer, '!define VERSION "1.0.15"', '!define VERSION "' + INSTALL_VERSION + '"')
    installer = replace(installer, 'VIProductVersion "1.0.15.0"', 'VIProductVersion "' + INSTALL_VERSION + '.0"')
    for label in "FileVersion", "ProductVersion":
        installer = replace(installer, ' "' + label + '" "1.0.15"', ' "' + label + '" "' + INSTALL_VERSION + '"')
    installer = replace(installer, '!define PRODUCT "浮词"', '!define PRODUCT "' + START_GROUP + '"')
    installer = replace(installer, ' "ProductName" "浮词"', ' "ProductName" "' + START_GROUP + '"')
    installer = replace(installer, r'"$LOCALAPPDATA\Programs\FloatingLyrics"', '"$LOCALAPPDATA\\Programs\\' + PROGRAM + '"')
    installer = replace(installer, r'\Uninstall\FiciFloatingLyrics"', '\\Uninstall\\' + REG + '"')
    installer = replace(installer, '"$SMPROGRAMS\\浮词（安装版）"', '"$SMPROGRAMS\\' + START_GROUP + '"')
    installer = replace(installer, 'OutFile "' + nsis.SETUP + '"', 'OutFile "' + SETUP + '"')
    sources["installer.nsi"] = installer
    upgrade = replace(sources["upgrade.nsh"], '"wadsxafc/lyrics-flowing/windows-x64"', '"' + FAMILY + '"')
    # Preview1 already has an explicit Preview family/version receipt. Do not
    # allow the stable channel's old legacy exceptions in this variant.
    upgrade = replace(upgrade, '  StrCmp "$OldVersion" "1.0.13" legacy13\n  StrCmp "$OldVersion" "1.0.14" legacy14\n', '')
    upgrade = replace(upgrade, '  legacy13:\n  StrCmp "$OldCommit" "c1d692c9b12fc34a4541f715b7d2c1b9d6cc5ecc" known done\n  legacy14:\n  StrCmp "$OldCommit" "e0f064b61adfe3f64a79f99a3fa0a838806d6200" known done\n', '')
    sources["upgrade.nsh"] = upgrade
    for name, content in sources.items():
        if name.endswith(".nsi") and "RequestExecutionLevel user" not in content:
            raise ValueError("the Preview must be a per-user install")
        (tmp / name).write_text(content, encoding="utf-8-sig")


def build(archive, out, compiler, commit, archive_digest):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("expected exact source commit")
    if not re.fullmatch(r"[0-9a-f]{64}", archive_digest) or nsis.sha(archive) != archive_digest:
        raise ValueError("preview input ZIP digest mismatch")
    if any((out / name).exists() for name in (SETUP, SUM, MANIFEST)):
        raise ValueError("preview output directory already contains release assets")
    out.mkdir(parents=True, exist_ok=True)
    tool = shutil.which(compiler) or str(Path(compiler).resolve(strict=True))
    with tempfile.TemporaryDirectory(prefix="fici-manual-preview-") as work:
        tmp = Path(work)
        rows, dirs = nsis.unpack(archive, tmp, commit)
        # No official updater source/ref, even after this preview's source is public.
        stamp = tmp / "build-info.json"
        info = json.loads(stamp.read_text(encoding="utf-8"))
        if info.get("source") is not None or info.get("source_ref") is not None:
            raise ValueError("the preview must be built with --local-preview")
        info.update(channel=CHANNEL, kind="Windows preview with isolated preview updates", previewTag=TAG,
                    previewRevision=PREVIEW_REVISION, previewInstallVersion=INSTALL_VERSION,
                    previewUpdater="github-preview-tags-v1")
        stamp.write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        render_templates(tmp)
        nsis.macros(tmp, rows, dirs)
        ownership = tmp / ".fici-program-files.json"
        receipt = {"family": FAMILY, "sourceCommit": commit, "files": rows}
        ownership.write_bytes((json.dumps(receipt, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8"))
        own_sha = nsis.sha(ownership)
        subprocess.run([tool, "launcher.nsi"], cwd=tmp, check=True)
        define = "/D" if Path(tool).suffix.lower() == ".exe" else "-D"
        subprocess.run([tool, define+"APP_COMMIT="+commit,
                        define+"OWNERSHIP_SHA="+own_sha, "installer.nsi"], cwd=tmp, check=True)
        for name in (SETUP, "FloatingLyrics.exe"):
            with (tmp / name).open("rb") as stream:
                if stream.read(2) != b"MZ":
                    raise ValueError("the NSIS compiler did not make a Windows executable")
        setup = out / SETUP
        shutil.copyfile(tmp / SETUP, setup)
        digest = nsis.sha(setup)
        rows.update({"build-info.json": nsis.sha(stamp), ".fici-program-files.json": own_sha,
                     "FloatingLyrics.exe": nsis.sha(tmp / "FloatingLyrics.exe")})
        (out / SUM).write_text(f"{digest} *{SETUP}\n", encoding="ascii")
        manifest = dict(channel=CHANNEL, prerelease=True, previewTag=TAG, version=nsis.VERSION,
                        previewRevision=PREVIEW_REVISION, previewInstallVersion=INSTALL_VERSION,
                        appCommit=commit, sourceRepository=ORIGIN,
                        installationDirectory=r"%LOCALAPPDATA%\Programs" + "\\" + PROGRAM,
                        profileDirectory=r"%LOCALAPPDATA%" + "\\" + PROFILE, updaterEligible=True, stableUpdaterEligible=False,
                        installer=SETUP, installerBytes=setup.stat().st_size, setupSHA256=digest,
                        archiveSHA256=archive_digest, files=rows)
        (out / MANIFEST).write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"{SETUP}: {len(rows)} file digests, {setup.stat().st_size:,} bytes, SHA-256 {digest}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--makensis", default="makensis")
    parser.add_argument("--expected-commit", required=True)
    parser.add_argument("--expected-sha256", required=True)
    args = parser.parse_args()
    build(args.archive, args.out, args.makensis, args.expected_commit, args.expected_sha256)


if __name__ == "__main__":
    main()
