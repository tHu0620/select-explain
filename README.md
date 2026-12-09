# select-explain · DSH 划词提问插件

**DeepSeek Harness（DSH）插件**：在任意 Windows 应用里选中文字，按热键让 DeepSeek 解释，答案显示在答题窗，并可用 DSH 桌宠朗读。

本仓库提供两种用法：

| 用法 | 入口 | 适合 |
| --- | --- | --- |
| **DSH 插件（推荐）** | DSH 插件市场安装 | 已装 DSH，想随 DSH 启停、在设置页配置 |
| 独立应用 | 根目录 `start.cmd` | 不装 DSH，或想单独运行 |

## 通过 DSH 插件市场安装（推荐）

1. 打开 DSH，进入 **插件 → 插件市场**（DSH 0.2.0 及更早：**设置 → 插件市场**）。
2. 搜索 **划词提问** 或 **select-explain**。
3. 点安装；装好后刷新页面（需要时重启 DSH）。插件会自动拉起划词应用。
4. 打开 **设置 → 划词提问**，按需修改热键、模型、朗读音色。
5. 在 Word / 浏览器 / Typora 里选中文字，按 `Alt+Shift+D` 提问。

> 插件市场的数据来自 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 目录。市场里暂时搜不到时，用下面的命令安装；收录后就可以直接在市场里点安装。

### 命令行安装（市场搜不到时）

DSH Desktop 的 profile 由桌面应用管理，不能直接用 `dsh plugin --profile desktop` 安装；请在插件市场里安装，或让 DSH 里的 agent 用 `plugin_manager install_bundle` 安装本地目录。普通 `dsh web` 可以用：

```sh
dsh plugin --profile web add github:tHu0620/select-explain#path:/packages/dsh-select-explain
```

本地开发或已 clone 仓库：

```text
plugin_manager install_bundle <仓库>\packages\dsh-select-explain
```

> 目录安装是链接安装。对本插件执行 `plugin_manager remove_bundle` 会顺着链接清空源目录；卸载前先提交或备份。详见 [插件 README](packages/dsh-select-explain/README.md)。

## 独立应用（可选）

不装 DSH 也能单独运行。独立版和插件版功能相同，但配置、历史、术语本各存一份。

### 启动

```cmd
start.cmd
```

或手动：

```cmd
set ELECTRON_RUN_AS_NODE=
"%USERPROFILE%\.dsh\electron\electron.exe" "C:\Users\18665\Documents\deepseek-harness\default-workspace\select-explain"
```

> 启动前必须清掉环境里的 `ELECTRON_RUN_AS_NODE`，否则 Electron 会以纯 Node 模式启动并报 `Cannot find module 'electron'`。`start.cmd` 已处理。

开机自启：已配置好。`autostart.vbs` 用隐藏窗口方式调 `start.cmd`，快捷方式在
`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\select-explain.lnk`
（`Win+R` → `shell:startup` 可看到）。**取消自启** = 删掉这个 `.lnk`。删了之后想手动启动就运行 `start.cmd`。

> 开机自启会先起 5 个进程（Electron 主进程 + GPU + 网络 + 2 个渲染进程）。实测**空闲时 CPU 约 0.3% 单核、内存约 600MB**，之后没有任何轮询/定时器，不联网。刚启动的 15 秒内会有一次 GPU/窗口初始化，CPU 短暂到 2~3%，之后归零。

## 用法

| 操作 | 说明 |
| --- | --- |
| 选中文字 + `Alt+Shift+D` | 弹出提问卡片，可写自定义问题，或点「解释 / 翻译 / 概括」直接发 |
| 选中文字 + `Alt+Shift+E` | 快速解释：跳过提问卡片，直接开始回答 |
| 答题窗「🔊」 | 朗读整篇答案（按句分块，不再只读前 480 字）；朗读中变成 ⏹，再点即停 |
| 答题窗「桌宠」 | 把答案摘要推进 DSH 桌宠气泡（默认不自动推，因为气泡字太小） |
| 答题窗「复制」 / 底部输入框 | 复制全文 / 多轮追问 |
| 托盘图标 | 显示热键、测试桌宠气泡、退出 |

选区是靠模拟 `Ctrl+C` 抓剪贴板拿到的（`capture.ps1`）。抓不到时卡片会提示「该窗口可能不支持 Ctrl+C 复制」——少数自绘界面（部分游戏、Canvas 文档预览）属于这种情况。
同时会用 UIA / Word COM 读一次**当前文档全文**作为背景资料（`fulltext.ps1`，只读，不会动你的文档），提问卡片上会显示「背景 N 字」。

## 配置 `config.json`

```json
{
  "hotkey": "Alt+Shift+D",          // 提问热键
  "quickHotkey": "Alt+Shift+E",     // 快速解释热键（跳过提问卡片）
  "petBaseUrl": "http://127.0.0.1:56955",
  "petSegment": "/dsh-pet-7340",    // dsh-pet 路由（版本升级可能变）
  "petId": "main",
  "petSurface": "desktop",          // desktop / web / any，失败会自动降级重试
  "model": "deepseek-flash",
  "autoPushPet": false,             // 答完是否自动推气泡（默认关，改看答题窗 + 语音）
  "bubbleMaxChars": 240,            // 气泡文字上限
  "bubbleSpeak": false,             // 气泡接口自带的朗读（会连气泡一起弹，一般不用）
  "speakAnswer": true,              // 答完自动语音朗读
  "speakMaxChars": 480,             // 朗读文字上限（超出在句号处截断）
  "speakRate": "+0%",               // 语速，-50% ~ +100%
  "voiceName": "edge/zh-CN-XiaoxiaoNeural",  // 音色，见下
  "maxTokens": 900,
  "temperature": 0.3,
  "documentContext": true,          // 是否读取文档全文作为背景
  "documentContextMaxChars": 20000
}
```

API key 无需手填：启动时自动从 DSH profile 的 `cordis.patch.yml` 里找 `api.deepseek.com` 的 Bearer key；也可用环境变量 `DEEPSEEK_API_KEY` 覆盖。key 不会被写进 `config.json`。

可用音色（`GET /dsh-pet-7340/voice/voices`）：
`edge/zh-CN-XiaoxiaoNeural`（晓晓·女）、`edge/zh-CN-XiaoyiNeural`（晓伊·女）、`edge/zh-CN-YunxiNeural`（云希·男）、`edge/zh-CN-YunjianNeural`（云健·男）、`deepseek/stella`、`deepseek/tide`。
音色 id **必须带 `edge/` 前缀**，只写 `zh-CN-XiaoxiaoNeural` 会报 `voice not found`。

## 语音朗读的实际行为

答题窗拿到答案后，主进程 `POST {petBaseUrl}{petSegment}/voice/speak`，body `{text, voice, rate}`。
成功返回 mp3 字节流（`content-type: audio/mpeg`），主进程 base64 后交给答题窗用 `<audio>` 播放；
失败返回 JSON（`{"ok":false,"reason":"generate-error","message":"voice synthesis failed"}`），界面弹「朗读失败」。
所以声音是**和桌宠同一套 Edge TTS 音色**，但播放由本程序做，桌宠嘴巴不会跟着动。
Edge 合成偶尔失败（尤其第一次），程序会自动重试一次。

**朗读控制（新指令覆盖旧指令）**：每次朗读都会拿到一个递增的代数（epoch）。

- 点「🔊」会把整篇答案按句切成 ≤260 字的小段逐段合成，**读完整篇**，不再截断在 480 字；
- 朗读中再点「🔊」或关窗/开始新一轮回答，旧代数立刻作废：在途的 TTS 请求被 `AbortController` 中止，
  主进程清空待读队列，答题窗同时停掉当前音频并清空本地队列，所以多按几次不会叠着读、也不会停不下来；
- 按「⏹」除了停本地播放，还会通知主进程 `answer:stop-speak`（递增代数 + 中止合成），桌宠端不会继续把旧的段落念完；
- 分块合成导致段与段之间可能有零点几秒间隙，这是刻意的（桌宠 TTS 并发上限 3，串行更稳）。

## 桌宠气泡的实际行为

气泡接口是 dsh-pet 的广播路由，无鉴权，可直接 `POST`：

```bash
curl -X POST "http://127.0.0.1:56955/dsh-pet-7340/broadcast?pet=main&surface=desktop" \
  -H "Content-Type: application/json" \
  -d '{"text":"测试气泡","duration":120000}'
```

已知限制：
- **desktop 模式的桌宠不是独立浮窗**，它画在 DSH 应用窗口内部。DSH 窗口被最小化或压在别的窗口后面时，`surface=desktop` 会返回 `pet-not-displayed`，气泡看不到。程序会自动降级试 `any`（气泡排队，DSH 回来时再显示）。
- 气泡文字按 `bubbleMaxChars` 在句号处截断，代码块/加粗标记会被剥掉。
- 如果 dsh-pet 升级后气泡不出现，先看 `run.log` 里 `[pet]` 行，再核对 `petSegment` 是否还是 `/dsh-pet-7340`：`GET http://127.0.0.1:56955/dsh-pet-7340/config` 有 200 就说明对。

## 已知限制

- 抓选区只走剪贴板路径，PowerShell 冷启动约 0.4–0.6 秒，热键后有一点点延迟。
- 文档全文只对 UIA 暴露 `Document` 控件的应用有效（Word、记事本、浏览器部分页面、Typora 视情况）；读不到时只带窗口标题。
- 追问多轮只存在于当前答题窗内，关窗即失。
- 透明窗口无法被 `CopyFromScreen` 截到（DirectComposition），这不是窗口没显示——用 `_hittest.ps1` 类命中测试验证。

## 排查

- `run.log`：每次启动重写，看 `[hotkey] fired` / `[quick] captured N chars` / `[doc] captured N chars via uia|word-com` / `[stream] done N chars` / `[speak] N chars -> audio/mpeg` / `[pet] surface -> {...}`。
- 语音失败先手工试：`curl -X POST http://127.0.0.1:56955/dsh-pet-7340/voice/speak -H "Content-Type: application/json" -d "{\"text\":\"测试\",\"voice\":\"edge/zh-CN-XiaoxiaoNeural\"}" -o t.mp3`，能出 mp3 就是本程序侧问题。
- 自检：`electron.exe . --selftest` 跑一遍 key 检测 + 一次问答 + 一次气泡 + 一次语音合成。
- 两窗布局：`electron.exe . --uitest` 生成 `shot-ask.png` / `shot-answer.png`。

## 公式（LaTeX）

答案里的 `$...$` / `$$...$$` 由本地 KaTeX 渲染（`vendor/katex/`，离线，约 590KB），不需要联网。
朗读和桌宠气泡会把公式转成中文读法：`\frac{1}{n}` → "1 除以 n"、`x^y` → "x 的 y 次方"、`|x|` → "x 的绝对值"、`a^{-1}` → "a 的负 1 次方"、`\ln x` → "ln x"（对数函数名不再被吞）、`\frac1x` → "1 除以 x"（省略花括号也认）、`\sqrt[3]{x}` → "立方根 x"；矩阵/多行环境读作"公式"，不会再念出反斜杠和美元符；单侧极限的正负号读"正/负"而不是"加/减"：`0^+`、`\lim_{x\to 0+}` → "0 正"，`0^-` → "0 负"，`0^{-}`、`x^{-1}` 同理；`-\infty` → "负无穷大"、`+\infty` → "正无穷大"；普通算式 `3+4`、`3-x` 仍按加减读；ε-δ 定义里的 `\forall`、`\exists` 读“对任意 / 存在”，`\varepsilon`、`\epsilon` 读 ε，`\Rightarrow`、`\implies` 读“推出”，`\mid` 读“满足”。

## 截图提问（Ctrl+Alt+S）

按 `Ctrl+Alt+S`（或托盘「截图提问」）→ 屏幕变暗 → 拖框选中要问的区域 → 松开后弹出提问窗，直接回车就让它解释这张图（默认问句「解释这张截图」）。
截图走 Electron `desktopCapturer`，按主显示器 DPI 换算裁剪，图片随问题一起以多模态方式发给模型；答案窗顶部会显示这张图。

## 语音提问（麦克风）

提问窗底部的 🎤：点一下开始录，再点一下结束 → 录成 16kHz 单声道 WAV → 交给桌宠的 `/voice/hear`（provider `dsh`）识别成文字填进输入框，改完回车发送。
识别失败时输入框会写明原因；`config.json` 里 `hearProvider` 可换（`dsh` 或 `deepseek`，后者需要桌宠进程能读到 `DEEPSEEK_API_KEY`，目前多半不可用）。
最多录 60 秒；首次使用若系统弹麦克风权限，允许即可（程序已自动放行 `media` 权限请求）。

## 模型切换与用量

托盘「模型」可在 `deepseek-flash` / `deepseek-reasoner` 间切换（写入 `config.json` 的 `model`，立即生效）。
答案窗顶部会显示本次用量：`模型 · 耗时 · tokens`（请求带 `stream_options.include_usage`，悬停状态行可看完整 usage JSON）。

## 数学符号朗读覆盖（2026-12 更新）

- 内置 120 条语料离线自检：`ELECTRON_RUN_AS_NODE=1 "$HOME/.dsh/electron/electron.exe" mathcheck.js`，逐条读法见 `数学朗读对照表.md`。
- 覆盖：希腊字母；集合/逻辑（∈ ∀ ∃ ⇒）；微积分（∫₀¹、∑、lim、∂、∇）；线性代数（矩阵逐行、转置、逆、范数、内积）；概率统计（X~N 读“服从”、E/Var/Cov、组合数）；分段函数（cases 读“分情况”）；多行对齐（aligned 逐行）；单侧极限（0⁺→“0 正”、0⁻→“0 负”、−∞→“负无穷大”）；重音（x̂→“x 帽”、x̄→“x 拔”、x⃗→“x 向量”）；百分比、度数、阶乘、省略号、ℓ/ℏ 等。
- 朗读前会清理 Markdown 表格（`|` 与 `|---|` 分隔行）、链接、图片、引用、脚注、HTML 标签和 `**` 星号。
- 图片/图表本身无法用语音朗读内容：请用截图提问（Ctrl+Alt+S）交给视觉模型解释。

## 对话上下文（默认只带最近 3 轮）

- 一次划词提问 = 一个新会话：新问题不会带上一次问过的内容。
- 同一回答窗里的追问，默认只把最近 3 组问答发给模型；更早的问答仍留在界面上可以回看，但不再发给模型（省 token，也避免旧话题干扰）。
- 需要长对话时，点标题栏的「长对话」按钮：当前窗口改为携带全部问答上下文；再点一次恢复默认。
- 实测（4 轮问答后再追问）：请求里是 `system + 最近 3 组问答 + 当前问题`。

## PDF 全文语境（2026-12）

- 在 Edge / Chrome / Acrobat / Foxit / SumatraPDF 里打开 PDF 后划词提问，工具会把**整份 PDF 的文本**当背景资料，而不是只给模型窗口标题。
- 实现：`pdfpath.ps1` 从窗口反查文件（① 地址栏 UIA → ② 进程命令行 → ③ 按标题在桌面/文档/下载浅层搜索），`pdftext.js` 用本地 `vendor/pdfjs`（离线，约 4.7MB）解析正文；在线 PDF（`https://…pdf`）先下载到临时目录解析，用完即删。
- 中文/日文 PDF 的 CMap 已随 `vendor/pdfjs/cmaps` 打包，不联网；扫描版（图片型）PDF 没有文本层，仍请用截图提问（Ctrl+Alt+S）。
- 解析在后台进行（实测约 1.4 秒，含 PowerShell 反查），提问窗不等待；答案窗最多等 2.5 秒背景资料。
- 自检：`env -u ELECTRON_RUN_AS_NODE "$HOME/.dsh/electron/electron.exe" . --pdftest <PDF窗口hwnd>`，正常输出 `[pdftest] … source:"pdf"` 与 `OK`。

## 热键设置（2026-12）

托盘菜单 → `热键设置…`（或直接改 `config.json` 里的 `hotkey` / `quickHotkey` / `shotHotkey`）。

- 点一下按键框，再按下新组合键即可；保存后**立即生效**，无需重启。
- 只接受字母/数字/F1–F12（可带 Ctrl/Alt/Shift/Super）；至少需要一个修饰键，F 键可单独使用。
- 与其他程序冲突时会提示"注册失败"并**自动回滚**到原热键，不会把三个热键一起搞丢。
- 和另一个功能的热键重复会被拒绝；"恢复默认"一键回到 Alt+Shift+D / Alt+Shift+E / Ctrl+Alt+S。
- 自检：`electron.exe . --settingstest`，会输出注册/回滚/重复拦截结果并写 `shot-settings.png`。

## 术语本与历史记录（2026-12）

### 术语本去重
- 同名术语（忽略空格与大小写）只保留一条：再次收录时**新定义覆盖旧定义**，不会堆重复条目。
- 启动时会自动压缩 `terms.jsonl` 里的历史重复项（保留最后写入的那条），日志 `[terms] compacted N duplicates`。
- 术语本窗口顶部新增搜索框，可按术语名/定义/出处过滤，`/` 聚焦，Esc 关闭。

### 历史记录搜索
- 托盘菜单 →「搜索记录…」打开记录窗：搜索问题、选中原文、窗口标题；点击任意条目回看已保存的完整答案。
- 记录窗只读，不删除 `history.jsonl`；默认展示最近 200 条。

### 自检
```bash
ELECTRON_RUN_AS_NODE=1 "$HOME/.dsh/electron/electron.exe" . --searchtest
# 期望：[searchtest] {"upsert":true,"compactOk":true,...} 与 [searchtest] OK
```

## 绿色版与资源占用（2026-12）

- 打包：`powershell -NoProfile -ExecutionPolicy Bypass -File make-green.ps1` → `dist\select-explain`（约 5 MB），双击 `start.cmd` 启动。绿色包复用已安装的 `%USERPROFILE%\.dsh\electron` 运行时：把整个运行时复制进包里时，复制出来的 `electron.exe` 会偶发 `0x80000003` 启动崩溃（WER 出错偏移固定 `0x1121518`，同 exe 同命令时好时坏），故不内置；详见 `打包说明.md`。
- 内存实测：正常 GPU 加速约 560 MB（5 进程）；加 `--disable-gpu` 约 360 MB（4 进程）。透明窗和 KaTeX 会走软件合成，暂不设为默认；想省内存可在快捷方式里自己加 `--disable-gpu` 试。
- 启动排查：若双击后无窗口且 `run.log` 为空，多半是还有残留实例占着单实例锁——`electron.exe .` 的命令行不含项目目录名，要按项目路径或 `--user-data-dir` 过滤后全部结束，再启动。

## 作为 DSH 插件安装（2026-12）

仓库里的 `packages/dsh-select-explain/` 是一个 DSH bundle（宿主插件 `dsh-select-explain`），由 DSH 拉起本应用，不再依赖手动 `start.cmd`。

- 安装：`plugin_manager install_bundle`，target 填本机 `packages/dsh-select-explain` 目录的绝对路径；安装后的 entryId 是 `include:dsh-select-explain`，启停都用它。
- 注意：目录安装是**链接安装**。实测对本插件执行 `plugin_manager remove_bundle` 会顺着链接清空这个源目录（`packages/dsh-select-explain` 被删空）。卸载或重装前先把该目录备份/提交，源目录被删后可用 `git checkout -- packages/dsh-select-explain` 恢复。
- 运行数据：`%USERPROFILE%\.dsh\profiles\<profile>\select-explain\`（配置、术语本、历史、截图都落在这里）；插件升级只同步代码，不覆盖这些数据文件。
- 首次启用会把包内 `app/` 同步到该目录，再用 `%USERPROFILE%\.dsh\electron\electron.exe` 启动；所以仍需本机已装 DSH 桌面版。
- 热键、托盘、语音、划词行为与绿色版完全一致；桌宠 TTS 仍依赖 dsh-pet 的 `127.0.0.1:56955`。
- 安装/升级后刷新一次 DSH 页面，设置页会多出「划词提问」一节：可改三个热键、模型、`max_tokens`、文档语境、朗读音色等；保存会写 profile 下的 `config.json` 并自动重启应用。接口是同源的 `/dsh-select-explain-api/config`。
- 如果你之前用 `autostart.vbs` 配过开机自启，建议禁用 `Startup\select-explain.lnk`，避免与插件双开抢单实例锁；回退时删插件、再恢复该快捷方式即可。

## 截图

![划词提问](shot-ask.png)

![答案窗口](shot-answer.png)

![热键设置](shot-settings.png)
