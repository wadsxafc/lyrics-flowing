# 浮词 1.0.15 Preview 1 · Windows x64 手动安装

这是单独的手动预览。下载预发布页面的 FloatingLyrics-1.0.15-Preview1-win64-Setup.exe，双击按正常 Windows 提示安装，然后打开开始菜单的「浮词（预览版）」。不需要解压，也不需要管理员或测试账户。安装器没有 Authenticode 发行者签名；SHA-256 是文件校验，不是发布者签名。Windows 的常规安全提示和系统策略照常生效。

- 预览程序与配置都独立，不读取、复制、覆盖或移除正式版数据；本地歌词、时间微调、封面、设置从新配置开始。
- 安装位置：%LOCALAPPDATA%\Programs\FloatingLyrics-Preview；预览配置：%LOCALAPPDATA%\FloatingLyrics-Preview。
- 这条通道不进入正式版更新列表，也不支持从预览内自动安装更新。需要移除时，在 Windows「已安装的应用」卸载「浮词（预览版）」；不会移除正式版或两者的个人资料。
- 预览包含新版的歌词进场、窗口关闭/最小化行为和窗口菜单。正式安装版的更新服务仍走单独的正式版验证流程。

## 发布维护者

推送 exact commit 到 candidate/manual-preview。构建 workflow 只上传 floating-lyrics-windows-x64-manual-preview 的三个文件，不创建 Release、不运行安装。核对运行的 head SHA、preview-build.json 的 appCommit 和 preview-sha256.txt，再将三个文件挂到指向该提交的 v1.0.15-preview.1 GitHub **预发行**（prerelease=true，非 latest）。不要把预览资产改名为正式 Setup，或用于 v1.0.15 标签。
