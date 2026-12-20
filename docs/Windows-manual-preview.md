# 浮词 1.0.15 Preview 3 · Windows x64

- 已装 Preview 2：开始菜单打开「浮词（预览版）」，在「版本与更新」里检查。浮词可在后台校验和下载；随后点「打开 Windows 安装器」确认覆盖安装，无需卸载。也可以退出浮词后双击下载的 Setup。
- 已装 Preview 1：旧版没有更新入口。退出浮词后双击本版 Setup，一次覆盖即可；设置仍在原预览配置目录。
- 首次试用：双击本版 Setup。从开始菜单启动「浮词（预览版）」。与正式版并存，不读取、移除或迁移正式版的设置。

右键浮词画面或按 Alt+M 打开菜单，进入「版本与更新」；下载完成后菜单会显示「更新已就绪」。预览版没有常驻菜单按钮，也没有托盘入口。点 X 或按 Alt+F4 退出；点 − 只最小化到任务栏。若旧「浮词（安装版）」还在同时运行，它的托盘图标与预览版无关。

安装位置是 `%LOCALAPPDATA%\Programs\FloatingLyrics-Preview`；预览配置是 `%LOCALAPPDATA%\FloatingLyrics-Preview`。现有正式版不更新到预览版。

Preview 3 只查下一号预发行 `v1.0.15-preview.4`；不存在时显示「暂无下一版预览」，不从正式版或别的仓库取包。下载可以取消、稍后安装或关闭自动检查。若 Windows 还没确认安装器已打开，浮词继续运行；可以重新核验并在资源管理器定位文件，或者复制安装包目录。安装器未签名，SHA-256 不代替发行者签名；不绕过 Windows 安全设置，也不静默安装。

## 发布维护者

将 exact commit 快进到 `candidate/manual-preview`。工作流只上传 `floating-lyrics-windows-x64-manual-preview` 的 Setup 和两份收据，不安装、不创建 Release。核对 Actions head SHA、`preview-build.json` 的 `appCommit`、文件大小和 SHA-256 后，将产物挂到指向该提交的 GitHub **预发行** `v1.0.15-preview.3`，不要置为 latest。Preview 2 查的文件名是 `FloatingLyrics-1.0.15-Preview3-win64-Setup.exe`，该版 Windows 内部版本为 `1.0.17`。不要覆盖已发布的预览号，不提交到正式 `v1.0.15` 的发布门禁；下一版内部安装版本必须严格递增。
