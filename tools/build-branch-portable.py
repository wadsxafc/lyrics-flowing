"""Cross-build a private Windows x64 test ZIP from the pinned stock Electron runtime.

Example: python tools/build-branch-portable.py electron-v37.10.3-win32-x64.zip FloatingLyrics-win64.zip
The input digest is published in the npm 'electron' package's checksums.json.
No installer, network access, signing key, registry update or device is needed.
"""
import argparse, hashlib, json, subprocess, zipfile
from pathlib import Path
ROOT=Path(__file__).resolve().parents[1]
RUNTIME='37.10.3'
DIGEST='af69b8a4326432a8bf655eb23f808dcff02bcb2555cac9667e72e943f53542e4'
PREFIX='FloatingLyrics/'
def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('runtime_zip',type=Path)
    ap.add_argument('output_zip',type=Path)
    provenance = ap.add_mutually_exclusive_group()
    provenance.add_argument('--local-preview', action='store_true', help='Build a private local test package (default).')
    provenance.add_argument('--published-ref', help='Record a previously verified remote Git ref for this exact source commit.')
    args=ap.parse_args()
    local_preview = not args.published_ref
    manifest=json.loads((ROOT/'package.json').read_text(encoding='utf-8'))
    lock=json.loads((ROOT/'package-lock.json').read_text(encoding='utf-8'))
    if lock['packages']['node_modules/electron']['version']!=RUNTIME:
        raise ValueError('Update the pinned Electron version and official checksum together.')
    if manifest['version']!=lock['version'] or manifest['version']!=lock['packages']['']['version']:
        raise ValueError('Application version and lockfile disagree.')
    with args.runtime_zip.open('rb') as f:
        if hashlib.file_digest(f,'sha256').hexdigest()!=DIGEST:raise ValueError('Runtime checksum mismatch.')
    sha=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip()
    branch=subprocess.check_output(['git','branch','--show-current'],cwd=ROOT,text=True).strip() or None
    tracked=subprocess.check_output(['git','ls-files','-z','src','assets','backend','runtime'],cwd=ROOT).decode().split('\0')
    app_files=['main.js','preload.js','package.json','LICENSE','README.md']+[
        s for s in tracked if s and not s.startswith(('assets/refs/','backend/test_')) and s!='runtime/python-embed.zip']
    # ZIP members are laid out exactly as a stock Electron app, without running
    # any post-install scripts or invoking a separate unsigned legacy launcher.
    with zipfile.ZipFile(args.runtime_zip) as stock,zipfile.ZipFile(args.output_zip,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as out:
        for item in stock.infolist():
            name=item.filename
            if item.is_dir() or name=='resources/default_app.asar': continue
            if name.startswith('locales/') and name not in ('locales/en-US.pak','locales/zh-CN.pak','locales/zh-TW.pak'):continue
            out.writestr(PREFIX+'engine/'+('FloatingLyrics.exe' if name=='electron.exe' else name),stock.read(item))
        for name in app_files:out.write(ROOT/name,PREFIX+'engine/resources/app/'+name)
        for demo,name in [(True,'Open-Demo.cmd'),(False,'Open-Player.cmd')]:
            flags=' --demo' if demo else ''
            cmd='@echo off\r\nsetlocal\r\nset "ELECTRON_RUN_AS_NODE="\r\nstart "" "%~dp0engine\\FloatingLyrics.exe"'+flags+' "--profile=%LOCALAPPDATA%\\FloatingLyrics-Branch-20261219"\r\n'
            out.writestr(PREFIX+name,cmd.encode('ascii'))
        out.write(ROOT/'assets/demo/long-line.lrc',PREFIX+'sample.lrc')
        guide='''浮词 · 独立开发分支 / Windows 10–11 x64
完整解压后运行 Open-Demo.cmd，无需安装，不开酷狗也能看。
在歌词窗内右键 → 本曲歌词 → 使用本地 LRC… → 选本目录的 sample.lrc。
再点 本曲歌词 → 恢复自动匹配，可回到原来的演示歌词。导入不改动原文件。
结束演示时，从托盘或右键菜单选“退出浮词”；接着打开酷狗 Windows 桌面版并播放，用 Open-Player.cmd 体验真实歌曲。
测试进度：保持酷狗主窗口不最小化；在酷狗依次快进、后退、暂停后拖动，再单独最小化浮词并切两首、重新展开。收到有效进度后，浮词应该直接显示当前句；新歌词未就绪时只显示“正在寻找歌词”。
如果酷狗没有通过 Windows 提供进度且主窗口也最小化了，浮词只能等较慢的检查点，不保证立刻跟上。
两个入口共用一个独立的体验配置目录：%LOCALAPPDATA%\\FloatingLyrics-Branch-20261219。不会写入原版浮词的用户配置。
这是独立分支的试用构建，不是主线正式版；应用未签名，不含歌曲音频。原项目及许可证见 engine/resources/app。
'''
        if local_preview:
            guide += '''本次构建仅供私下验证，源码提交没有推送到 GitHub。
歌词始终偏早或偏晚时：右键 → 本曲歌词 → 对齐时间。提前或延后只移动词，不影响声音和进度。
需要弄清自动歌词、缓存、纯音乐占位和时钟分别什么情况时，用同一菜单中的“复制对齐诊断”；剪贴板不会写入歌名或歌词。
'''
        guide=f"版本：{manifest['version']} / {sha[:12]}\n"+guide
        out.writestr(PREFIX+'Read-me.txt',guide.replace('\n','\r\n').encode('utf-8-sig'))
        out.writestr(PREFIX+'build-info.json',json.dumps({
            'upstream':'https://github.com/wadsxafc/lyrics-flowing',
            'source':None if local_preview else 'https://github.com/wadsxafc/lyrics-flowing',
            'source_ref':args.published_ref,
            'checkout_branch':branch,
            'commit':sha,'version':manifest['version'],'electron':RUNTIME,
            'electron_archive_sha256':DIGEST,'arch':'win32-x64',
            'kind':'unpublished local preview' if local_preview else 'local build from published source',
        },indent=2))
    with zipfile.ZipFile(args.output_zip) as out:
        assert out.testzip() is None
        assert out.read(PREFIX+'engine/FloatingLyrics.exe').startswith(b'MZ')
        assert out.read(PREFIX+'engine/resources/app/runtime/python/python.exe').startswith(b'MZ')
        assert out.read(PREFIX+'engine/resources/app/main.js')==(ROOT/'main.js').read_bytes()
        assert all(not p.startswith(('/', '../')) for p in out.namelist())
        print(f'{len(out.namelist())} verified ZIP entries, revision {sha[:12]}, {args.output_zip.stat().st_size:,} bytes')
if __name__=='__main__':main()
