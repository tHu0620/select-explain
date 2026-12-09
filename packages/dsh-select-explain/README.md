# select-explain

**DeepSeek Harness（DSH）插件**：由 DSH 宿主插件拉起本地 Electron 应用 **select-explain**，划词提问、截屏取词、术语本，三件事在同一个桌面助手里完成。

## 它做什么

- 插件激活时，把本包 `app/` 里的应用代码同步到 `<DSH profile>/select-explain/`
- 用 `~/.dsh/electron/electron.exe` 启动同步后的应用（不随包分发 Electron）
- 启动前清掉继承来的 `ELECTRON_RUN_AS_NODE`，否则 Electron 会以纯 Node 模式运行、不开窗口
- 同步时跳过 `config.json` / `terms.jsonl` / `history.jsonl` / `术语本.md`，升级只覆盖代码，不碰用户数据
- 停用插件或退出 DSH 时结束子进程（Windows 上用 `taskkill /T /F` 同步清进程树）

## 数据位置

应用把运行数据写在它自己的 `__dirname`，也就是：

```
<DSH profile>/select-explain/
  config.json       首次修改设置时由应用创建；缺失时使用内置默认值
  terms.jsonl       术语本
  history.jsonl     问答历史
  术语本.md         导出的术语本
```

`<DSH profile>` 通常是 `%USERPROFILE%\.dsh\profiles\desktop`。代码也在同一目录，但升级同步会保留上面这些数据文件。

## 从 DSH 插件市场安装（推荐）

1. 打开 DSH，进入 **插件 → 插件市场**（DSH 0.2.0 及更早：**设置 → 插件市场**）。
2. 搜索 **划词提问** 或 **select-explain**。
3. 点安装；装好后刷新页面（需要时重启 DSH）。插件默认启用并自动拉起应用。
4. 打开 **设置 → 划词提问**，按需修改热键、模型、朗读音色。

> 市场里暂时搜不到时，用下面的本地安装方式。市场数据来自 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 目录。

## 本地开发安装

用 DSH 的 `plugin_manager` 安装本目录：

```text
plugin_manager install_bundle <本目录的绝对路径>
```

安装后插件默认启用并立即拉起应用；停用插件会关闭应用。

警告：目录安装是链接安装。实测对本插件执行 `plugin_manager remove_bundle` 会顺着链接清空这个源目录。卸载/重装前先提交或备份本目录；被删后可在仓库里用 `git checkout -- packages/dsh-select-explain` 恢复。

## 使用前提

- Windows
- 本机有 DSH 的 Electron：`~/.dsh/electron/electron.exe`
- 语音朗读依赖 dsh-pet（软依赖，未安装时应用内语音功能降级）
- `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 里配置了 `deepseek-api`（应用自己读取 key，插件不保存 key）

## 配置

插件行配置写在 `cordis.patch.yml` 里：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `appDir` | `''` | 应用源目录；留空 = `<本包>/app`。本地开发可指向任意 checkout |
| `autoStart` | `true` | 插件激活时是否立刻拉起应用 |
| `electronPath` | `''` | Electron 可执行文件；留空 = `~/.dsh/electron/electron.exe` |

## 在 DSH 设置页修改应用配置

安装或升级插件后刷新一次 DSH 页面，设置页会多出「划词提问」一节。这里改的是应用自己的 `config.json`（热键、模型、`max_tokens`、文档语境、朗读等），保存后宿主插件自动重启应用；插件行配置（`appDir` / `autoStart` / `electronPath`）仍在上面的 `cordis.patch.yml` 里。

设置页读写的宿主接口是同源的 `/dsh-select-explain-api/config`（GET 读、POST 写），只接受白名单字段；应用未启动时接口也可用，保存会顺带拉起应用。

## 不在本包里

- Electron 运行时
- API key
- dsh-pet 桌宠（只通过 HTTP 软依赖，语音不可用时不影响问答）

## 已知限制

- 仅 Windows：应用依赖 UIA、PowerShell 和全局热键
- 如果已经用 `start.cmd` / `autostart.vbs` 拉起了旧实例，插件再启动会因单实例锁直接退出；请只保留一种启动方式
- 首次启用会把约 5.5 MB 应用代码复制到 profile；之后每次启用会覆盖代码文件，但保留数据文件
- `docs/DETAIL.md` 目前只是说明文档，未在 locale 里声明 `meta.detail`，插件详情页回落到本 README
