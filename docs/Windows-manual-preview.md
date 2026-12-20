# 浮词 1.0.15 Preview 4 · Windows x64

想换成[正式版](https://github.com/wadsxafc/lyrics-flowing/releases/latest)时，退出预览版，另行运行正式 Setup，随后从开始菜单打开「浮词（安装版）」。预览既不用卸载，也不会通过内置更新切换通道。两个版本各自保存设置和本地 LRC；已有的正式版资料不会被预览覆盖。

- 已装 Preview 3：开始菜单打开「浮词（预览版）」，在「版本与更新」里检查并按提示安装，自动校验和下载，无需卸载。也可以退出浮词后双击下载的 Setup。
- 已装 Preview 2：用内置更新时先升到 Preview 3，再更新到 Preview 4；也可以退出浮词，直接用本版 Setup 覆盖。
- 已装 Preview 1：旧版没有更新入口。退出浮词后双击本版 Setup，一次覆盖即可；设置仍在原预览配置目录。
- 首次试用：双击本版 Setup。从开始菜单启动「浮词（预览版）」。与正式版并存，不读取、移除或迁移正式版的设置。

右键浮词画面或按 Alt+M，选「版本与更新」。还没下载时可点「检查更新」，下载完成后点「安装更新」，再按 Windows 提示确认。预览版没有常驻菜单按钮，也没有托盘入口。点 X 或按 Alt+F4 退出；点 − 只最小化到任务栏。若旧「浮词（安装版）」还在同时运行，它的托盘图标与预览版无关。

安装位置是 `%LOCALAPPDATA%\Programs\FloatingLyrics-Preview`；预览配置是 `%LOCALAPPDATA%\FloatingLyrics-Preview`。现有正式版不更新到预览版。

Preview 4 只查下一号预发行 `v1.0.15-preview.5`；没有下一版时只显示当前版本。默认后台下载，可在「更新设置」中关闭，也可取消正在下载的更新。Windows 尚未确认打开时，浮词继续运行。若没有弹窗，可选「复制更新文件夹」，把路径粘贴到文件资源管理器地址栏。安装器未签名，文件校验不是发行者签名；仍按 Windows 提示确认，不静默安装。

## 发布维护者

将 exact commit 快进到 `candidate/manual-preview`。工作流只上传 `floating-lyrics-windows-x64-manual-preview` 的 Setup 和两份收据，不安装、不创建 Release。核对 Actions head SHA、`preview-build.json` 的 `appCommit`、文件大小和 SHA-256 后，将产物挂到指向该提交的 GitHub **预发行** `v1.0.15-preview.4`，不要置为 latest。Preview 3 查的文件名是 `FloatingLyrics-1.0.15-Preview4-win64-Setup.exe`，应用版本仍为 `1.0.15`，Windows 内部安装版本由 `1.0.17` 升为 `1.0.18`。不要覆盖已发布的预览号，不提交到正式 `v1.0.15` 的发布门禁；下一版内部安装版本必须严格递增。
