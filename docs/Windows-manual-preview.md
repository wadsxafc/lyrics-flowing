# 浮词 1.0.15 Preview 2 · Windows x64

已经装了 Preview 1：退出浮词，双击 Preview 2 的 Setup，一次覆盖升级，无需先卸载。仍使用原预览的独立安装位置、配置和卸载记录，不读取、移除或迁移正式版。旧的 Preview 1 不含更新器，需要这一次手动升级。

通常从开始菜单打开「浮词（预览版）」。开始菜单和资料保持独立：

- 安装位置：%LOCALAPPDATA%\Programs\FloatingLyrics-Preview。
- 预览配置：%LOCALAPPDATA%\FloatingLyrics-Preview。
- 只在本预览内查下一号预发行，如 Preview 2 查 v1.0.15-preview.3；未发布时显示「暂无下一版预览」，不会从正式版或别的仓库取包。
- 有下一版时可以后台检查和校验下载，可以取消、稍后安装或关闭自动检查。版本与更新里点击「打开 Windows 安装器」才提交给 Windows；不会自动点击安全提示。Windows 没有确认时浮词留在运行，仍可重新核验并定位或复制安装包目录。
- 这是现有预览 NSIS 的可更新版本，不是静默安装。当前安装器未签名；文件 SHA-256 不是发行者签名，系统安全提示与策略正常。有正当安全限制时不用放宽系统设置。

## 发布维护者

将 exact commit 推到 candidate/manual-preview。工作流只上传 floating-lyrics-windows-x64-manual-preview 的三个文件，不运行 Setup、不创建 Release。核对 Actions head SHA、preview-build.json 的 appCommit 和两个检查值，再挂到指向该提交的 v1.0.15-preview.2 GitHub **预发行**（prerelease=true，非 latest）。下一号更新使用当期对应的 Preview3 文件名和 v1.0.15-preview.3 tag，不能覆盖旧号，也不能提交到正式 v1.0.15 的发布门禁。Windows 内部预览安装版本必须严格递增。
