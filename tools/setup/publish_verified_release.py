#!/usr/bin/env python3
"""Publish the intact native-tested Windows installer once. No local or branch publishing."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time
import zipfile

REPO = "wadsxafc/lyrics-flowing"
REPO_ID = 1503024637
BASE = f"repos/{REPO}"
TAG = "v1.0.15"
REF = f"refs/tags/{TAG}"
BRANCH = "candidate/verified-updater"
WORKFLOW = "verified-update-candidate.yml"
ARTIFACT = "verified-1.0.15-candidate"
EXE = "FloatingLyrics-1.0.15-win64-Setup.exe"
SUMS = "setup-sha256.txt"
MANIFEST = "engine-manifest.json"
RELEASE_TITLE = "浮词 1.0.15"
WIN_STEPS = (
    "Check the app and the updater without network",
    "Build the checked source and native fixtures",
    "Upgrade a real 1.0.13 installation without removing user files",
    "Upgrade a real 1.0.14 installation and validate the forward bridge",
    "Keep only the tested 1.0.15 candidate; never upload the synthetic v16",
)
LIMIT = 300 * 1024 * 1024
SHA1 = re.compile(r"[a-f0-9]{40}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")


class GateError(Exception):
    pass


def require(ok, message):
    if not ok:
        raise GateError(message)


def gate_invocation(env, event, head):
    require(env.get("GITHUB_ACTIONS") == "true" and env.get("RUNNER_ENVIRONMENT") == "github-hosted",
            "Only a GitHub-hosted Actions worker may publish this tag.")
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REPOSITORY_ID") == str(REPO_ID)
            and env.get("GITHUB_EVENT_NAME") == "push" and env.get("GITHUB_REF") == REF,
            "This is not the official repository and tag.")
    require(event.get("ref") == REF and event.get("created") is True and event.get("deleted") is False,
            "Only the first creation of the release tag may run this job.")
    require(isinstance(head, str) and SHA1.fullmatch(head), "Checkout does not identify a source commit.")
    return head


def cli(*args, out=None):
    return subprocess.run(["gh", "api", "--hostname", "github.com", *args,
                           "-H", "X-GitHub-Api-Version: 2022-11-28"],
                          check=True, timeout=180, stdout=out if out is not None else subprocess.PIPE,
                          env={**os.environ, "GH_PROMPT_DISABLED": "1", "GH_NO_UPDATE_NOTIFIER": "1"})


def api(path, *args):
    return json.loads(cli(path, *args).stdout)


def tag_matches_main(query, expected):
    main = query(f"{BASE}/git/ref/heads/main")["object"]
    tag = query(f"{BASE}/git/ref/tags/{TAG}")["object"]
    if tag.get("type") == "tag":
        require(SHA1.fullmatch(tag.get("sha", "")), "Unexpected annotated-tag identity.")
        obj = query(f"{BASE}/git/tags/{tag['sha']}")
        require(obj.get("tag") == TAG, "Unexpected annotated tag.")
        tag = obj["object"]
    require(main.get("type") == "commit" and tag.get("type") == "commit"
            and main.get("sha") == tag.get("sha") == expected,
            "Official main, the official tag, and the checkout must identify the same commit.")


def select_checked_run(query, expected):
    path = (f"{BASE}/actions/workflows/{WORKFLOW}/runs?event=push&status=success"
            f"&branch=candidate%2Fverified-updater&head_sha={expected}&per_page=10")
    runs = query(path)["workflow_runs"]
    for run in runs:
        if not (run.get("head_sha") == expected and run.get("head_branch") == BRANCH
                and run.get("event") == "push" and run.get("status") == "completed"
                and run.get("conclusion") == "success" and (run.get("head_repository") or {}).get("full_name") == REPO
                and type(run.get("id")) is int and run["id"] > 0):
            continue
        run_id = run["id"]
        jobs = query(f"{BASE}/actions/runs/{run_id}/jobs?filter=latest&per_page=20")["jobs"]
        covered = any(job.get("name") == "verify" and job.get("conclusion") == "success"
                      and set(WIN_STEPS) <= {s.get("name") for s in job.get("steps", ()) if s.get("conclusion") == "success"}
                      for job in jobs)
        if not covered:
            continue
        found = []
        for item in query(f"{BASE}/actions/runs/{run_id}/artifacts?per_page=20")["artifacts"]:
            owner = item.get("workflow_run") or {}
            if (item.get("name") == ARTIFACT and item.get("expired") is False
                    and type(item.get("id")) is int and item["id"] > 0
                    and type(item.get("size_in_bytes")) is int and 0 < item["size_in_bytes"] <= LIMIT
                    and DIGEST.fullmatch(item.get("digest") or "")
                    and owner.get("id") == run_id and owner.get("head_sha") == expected
                    and owner.get("head_branch") == BRANCH
                    and owner.get("repository_id") == owner.get("head_repository_id") == REPO_ID):
                found.append(item)
        if len(found) == 1:
            return run_id, found[0]
    raise GateError("Exact commit has no successful Windows migration and forward-upgrade artifact.")


def checksum(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def extract_verified(archive, dest, candidate, expected):
    require(archive.stat().st_size == candidate["size_in_bytes"] and checksum(archive) == candidate["digest"][7:],
            "The archive size or SHA-256 does not match its Windows CI record.")
    with zipfile.ZipFile(archive) as zipped:
        infos = zipped.infolist()
        limits = {EXE: LIMIT, SUMS: 512, MANIFEST: 256 * 1024}
        require(len(infos) == len(limits) and {info.filename for info in infos} == set(limits),
                "The Windows artifact must contain just the setup, SHA-256, and provenance manifest.")
        for item in infos:
            require(not item.is_dir() and stat.S_IFMT(item.external_attr >> 16) in (0, stat.S_IFREG)
                    and not item.flag_bits & 1 and 0 < item.file_size <= limits[item.filename],
                    "An artifact entry is not a bounded ordinary file.")
            with zipped.open(item) as src, (dest / item.filename).open("xb") as out:
                left = item.file_size
                while data := src.read(min(left + 1, 1024 * 1024)):
                    require(len(data) <= left, "Artifact entry grew beyond its declared size.")
                    out.write(data)
                    left -= len(data)
                require(left == 0, "An artifact entry is incomplete.")
    exe = dest / EXE
    with exe.open("rb") as src:
        head = src.read(64)
        require(len(head) == 64 and head[:2] == b"MZ", "The tested asset is not a Windows EXE.")
        pe = int.from_bytes(head[60:64], "little")
        require(64 <= pe <= min(exe.stat().st_size - 6, 1024 * 1024), "Invalid Windows executable header.")
        src.seek(pe)
        head = src.read(6)
        require(head[:4] == b"PE\x00\x00" and int.from_bytes(head[4:], "little") in (0x14c, 0x8664),
                "Package does not use the supported Windows installer format.")
    digest = checksum(exe)
    manifest = json.loads((dest / MANIFEST).read_text(encoding="utf-8"))
    require(manifest.get("appCommit") == expected and manifest.get("setupSHA256") == digest,
            "The Windows installer does not identify the tagged commit.")
    require((dest / SUMS).read_text(encoding="ascii") == f"{digest} *{EXE}\n",
            "The published SHA-256 sidecar does not match the tested installer.")
    return {n: ((dest / n).stat().st_size, "sha256:" + checksum(dest / n)) for n in (EXE, SUMS)}


def no_existing_release(query, allow_id=None):
    for page in range(1, 11):
        rows = query(f"{BASE}/releases?per_page=100&page={page}")
        require(isinstance(rows, list), "Could not check existing releases.")
        require(not any(r.get("tag_name") == TAG and (allow_id is None or r.get("id") != allow_id) for r in rows),
                "This tag already has a release or draft. Nothing was overwritten.")
        if len(rows) < 100:
            return
    raise GateError("Could not rule out an existing release.")


def check_release(draft, release_id, notes, allow_draft):
    require(draft.get("id") == release_id and draft.get("tag_name") == TAG and draft.get("name") == RELEASE_TITLE
            and draft.get("body") == notes and draft.get("draft") is allow_draft and draft.get("prerelease") is False,
            "Release was unexpectedly changed. Do not overwrite it.")


def assets_ready(record, expected):
    assets = record["assets"]
    require(len(assets) <= len(expected) and len({a["name"] for a in assets}) == len(assets)
            and all(a["name"] in expected for a in assets),
            "A release asset was added or changed outside this run.")
    ready = len(assets) == len(expected)
    for asset in assets:
        digest = asset.get("digest")
        if asset.get("state") != "uploaded" or not digest:
            ready = False
        else:
            require((asset.get("size"), digest) == expected[asset["name"]], "GitHub's asset size or SHA-256 differs.")
    return ready


def publish_once(query, binary, dest, expected_assets, run_id, commit, pause=time.sleep):
    tag_matches_main(query, commit)
    no_existing_release(query)
    url = f"https://github.com/{REPO}/actions/runs/{run_id}"
    notes = ("- 酷狗窗口可见且数字可识别时，浮词直接接收快读的进度并后台核验同一帧。直报中断时仍能退回文件同步。"
             "\n- 新增应用内更新：后台下载并校验完成后，浮词会弹出「立即更新／稍后」。选择更新后由浮词安装并重新打开；如 Windows 提示确认，仍由你决定。右键菜单可手动检查更新。"
             "\n- 备用读屏不再因为酷狗最大化时的不可见边框丢掉整个进度栏；只读取窗口实际可见、没有被遮挡的部分。"
             "\n- 关闭窗口即退出，不再驻留托盘。最小化不退出，歌词继续同步。"
             "\n- 首句动效保留；第二句起恢复带回弹的落位，不在起始态停留，也不让动效推迟逐字着色。可选保留当句唱过的字的颜色。"
             "\n- 已装正式 1.0.13/1.0.14：退出旧版后运行本页 Setup，直接覆盖；不必卸载，保留旧正式版的设置、本地 LRC 和逐曲校准。"
             "\n- 已装 Preview：退出预览，另行运行本页正式 Setup，从开始菜单打开「浮词（安装版）」。两个版本可以共存，预览设置不会自动迁入。"
             "\n- 安装包未配置 Windows 发布者签名；正常的系统安全提示不会被关闭。"
             f"\n\n[Windows 普通账户升级验证]({url})\n源码：{commit}")
    draft = query(f"{BASE}/releases", "--method", "POST", "-f", f"tag_name={TAG}", "-f",
                  f"target_commitish={commit}", "-f", f"name={RELEASE_TITLE}", "-f", f"body={notes}",
                  "-F", "draft=true", "-F", "prerelease=false")
    release_id = draft.get("id")
    require(type(release_id) is int and release_id > 0, "GitHub did not identify a new release draft.")
    check_release(draft, release_id, notes, True)
    require(draft.get("assets") == [], "The draft is not an empty new release.")
    print(f"Created release draft {release_id}; no draft is automatically replaced or deleted.")
    for name in (EXE, SUMS):
        asset_type = "application/octet-stream" if name == EXE else "text/plain"
        binary(f"https://uploads.github.com/{BASE}/releases/{release_id}/assets?name={name}", "--method", "POST",
               "-H", f"Content-Type: {asset_type}", "--input", str(dest / name))
    for _ in range(12):
        draft = query(f"{BASE}/releases/{release_id}")
        check_release(draft, release_id, notes, True)
        if assets_ready(draft, expected_assets):
            break
        pause(5)
    else:
        raise GateError("Assets were not both verified; the release remains a draft.")
    tag_matches_main(query, commit)
    no_existing_release(query, release_id)
    live = query(f"{BASE}/releases/{release_id}", "--method", "PATCH", "-F", "draft=false", "-f", "make_latest=true")
    check_release(live, release_id, notes, False)
    require(assets_ready(live, expected_assets), "The live release did not return both verified assets.")
    url = f"https://github.com/{REPO}/releases/tag/{TAG}"
    require(live.get("html_url") == url, "Unexpected live release URL.")
    print(f"Published the exact Windows-tested assets: {url}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--verify-origin", action="store_true")
    mode.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    require(os.environ.get("GITHUB_EVENT_PATH"), "This workflow only runs from GitHub Actions; no local publishing.")
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True, timeout=15).strip()
    expected = gate_invocation(os.environ, event, head)
    tag_matches_main(api, expected)
    no_existing_release(api)
    run_id, artifact = select_checked_run(api, expected)
    print(f"Official {TAG} matches successful Windows run {run_id} for {expected}.")
    if args.verify_origin:
        return
    with tempfile.TemporaryDirectory(prefix="checked-release-", dir=os.environ["RUNNER_TEMP"]) as tmp:
        dest = Path(tmp)
        archive = dest / "from-verified-windows-job.zip"
        with archive.open("xb") as out:
            cli(f"{BASE}/actions/artifacts/{artifact['id']}/zip", out=out)
        expected_assets = extract_verified(archive, dest, artifact, expected)
        publish_once(api, api, dest, expected_assets, run_id, expected)


if __name__ == "__main__":
    try:
        main()
    except (GateError, KeyError, ValueError, zipfile.BadZipFile, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Release not confirmed; inspect the run/draft without replacing other assets: {error}") from None
