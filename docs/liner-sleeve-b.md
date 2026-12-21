# 浮词 · B「唱片内页」

独立的可选呈现方式，基于 Preview 5。右边的歌词跟着原有播放时钟落下，左边保存一张看得清的封绘；只有正在唱的位置着铜色。排版优先尊重原歌词的书写停顿。低频浮动克制，最早一行的既有逐字软入场和循环回到首句的规则没有另写一套。

右键或 Alt+M → 呈现方式 → 唱片内页。左下 A/B 面在封绘和唱片纹理之间切换，不暂停、不换歌、不重播歌词。浮词原貌继续使用已保存的集中／四周、封面清晰度和其他设置。

- 离线启动：在仓库目录运行 Electron 37，传入参数 . --demo --edition=sleeve，并用 --profile= 指向独立目录。
- 复验：用装有 NumPy 和 Pillow 的 Python 运行 tools/sleeve-fixture.py 输出目录；以同一 Electron 跑 tools/sleeve-proof-electron.cjs，并设置 SLEEVE_OUTPUT 到该目录。SLEEVE_VIDEO=1 另导出原生逐帧画面和 FFmpeg concat 清单。
- 展示素材《潮汐手札》的词、封绘及合成器乐均为此离线 fixture 的原创，不读取音乐库；不是酷狗实录或歌手录音。
