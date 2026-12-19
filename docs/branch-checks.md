# 长句与本地歌词：验收

本分支从 `653617c`（1.0.12）创建，没有发布到上游。所有示例均使用本仓库的演示封面与原创歌词，不需要酷狗账号。

## 亲手试一遍

1. 启动 `npm run demo`。在歌词窗上点右键，选择 **本曲歌词 → 使用本地 LRC…**，打开 `assets/demo/long-line.lrc`。试听时钟继续走，不需要重启。
2. 切到四周布局。长英文句不再整行消失，也不会为了七个落点砍掉后半句。如果窗口太小，浮词只把这一句折行，其余短句恢复原布局。
3. 退出浮词，重开演示：它还记得你选的文件。选择 **恢复自动匹配** 就撤销；原文件保留。在没有播放歌曲时，菜单不能导入。
4. 无需 Electron 的预览：`node tools/make-preview.js`，打开 `dist/floating-lyrics-preview.html`。组件、样式、渲染器与实际程序相同，只有播放时钟和按钮来自演示，并不播放音频。

## 程序验收

- **零依赖回归**：Node 22 或更新版本运行 `npm test`。覆盖 27、28、30、2000 个词的边界，重复时间戳、向后跳转、GBK 和带 BOM 的 UTF-16、导入中切歌、坏文件不覆盖、过期请求、Studio/Concert 同名版本以及晚到元数据。
- **真实 Electron 窗口**：准备 Electron（`npm ci`）及单独安装的 Playwright，运行 `node tools/smoke-electron.cjs`。该脚本用真正的右击、IPC 和原生菜单项，替换系统文件选择器的返回值。它会退出重开两次，并使用临时配置，绝不会导入私人歌词。Linux 无头环境可以设置 `ELECTRON_HEADLESS=1`；可选 `ELECTRON_PATH`、`PLAYWRIGHT_MODULE`、`SCREENSHOT_DIR` 指定现有工具及截图目录。
- **浏览器几何回归**：Python 安装 Playwright 和 Chromium 后执行 `python tools/smoke-preview.py`。或者用 `CHROMIUM_PATH` 指向已有 Chromium 可执行文件。脚本试 920×560、560×360、390×760 的长句、暂停、追帧、布局和拖动；逐个比较实际字块位置，检查不越界、不相互覆盖、不盖住控制栏，以及不会发出网络请求。传入一个目录可保留截图。
- **Windows 私有构建**：用 Python 3.11+ 运行 `python tools/build-branch-portable.py electron-v37.10.3-win32-x64.zip FloatingLyrics-win64.zip`。输入是版本锁定且按官方摘要核验的 Electron Windows x64 压缩包。解压后先用 `Open-Demo.cmd`（无需安装或账号），正常酷狗模式用 `Open-Player.cmd`。两个入口都使用独立的体验配置目录。

原生界面验收采用 Electron 的离线 Demo，浏览器采用虚拟播放时钟；两者都不是 Windows 真机酷狗、SMTC 或 OCR 验证。没有承诺电量、网络匹配正确率或真实音画延迟改善。离线导入靠播放器给出的曲名、歌手、专辑区分版本；若这些字段完全相同，软件无法从中推断录音版本。


## 进度跳转与快速切歌

- 正常版：打开酷狗和浮词；酷狗不最小化。播放时快进一段、后退同一段；暂停后往前后各拖一次；再快速切两首。单独最小化浮词，趁它隐藏时拖进度或切歌，恢复后也应显示当前位置。有明确新时间时浮词直接出目标句；新歌未加载时应显示“正在寻找歌词”，不会显示上首的词。用本地 LRC 核对时请选相同录音版本，文件固有的时间偏移和拖动不同步是两类问题。
- 模拟验证（不读取设备或账号）：npm test 运行时钟/乱序/缓存回归；用 ELECTRON_PATH 指定可运行的 Electron、PLAYWRIGHT_MODULE 指向 Playwright（如未安装在当前环境），然后运行 node --test tools/smoke-timeline-electron.cjs。这个 Electron 试验实际使用主进程、原生窗口隐藏/最小化、进程间通信和渲染层，只以合成 SMTC/OCR 文件代替 Windows 的输入，不属于 Windows 酷狗真机联调。
- SMTC 的 position 是 LastUpdatedTime 那一刻的位置，不是每次读取时的即时位置：[Microsoft Learn 文档](https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssessiontimelineproperties)。过时或重复的锚点不会重放。窗口 OCR 每轮看到的是整秒；缺少 SMTC 且 OCR 不可用时，无法承诺立即重新同步。
