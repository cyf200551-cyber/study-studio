# 客户端安装说明（Claude Code / Codex / Cursor / Windsurf / VS Code / Antigravity / DSH）

[返回 README](../README.md) · [macOS / Linux 音频后端](audio-platforms.md)

`scripts/install-universal.mjs` 只注册同一个 stdio MCP 服务（`agents` 目标只安装通用 Skill；`dsh` 目标生成 YAML 覆盖层，见第 6 节）：

```text
command: <当前 Node 可执行文件>
args:    ["<仓库绝对路径>/server/index.mjs"]
```

它不会启动后台模型调用，不会读取 `~/.dsh/.credentials.yaml` 或任何私有凭据文件，也不会替用户选择模型。模型 Key 只在用户显式设置对应环境变量、并且宿主真正发请求时使用。

## 1. 支持的安装目标

| 目标 | 配置路径（均从当前用户 HOME 推导） | 写入格式 |
|---|---|---|
| `claude` | `~/.claude.json` | JSON 根键 `mcpServers` |
| `codex` | `~/.codex/config.toml` | TOML `[mcp_servers.study-studio]` |
| `cursor` | `~/.cursor/mcp.json` | JSON 根键 `mcpServers` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` | JSON 根键 `mcpServers` |
| `vscode` | Windows：`%USERPROFILE%\AppData\Roaming\Code\User\mcp.json`<br>macOS：`~/Library/Application Support/Code/User/mcp.json`<br>Linux：`~/.config/Code/User/mcp.json` | JSON/JSONC 根键 `servers`，条目含 `"type": "stdio"` |
| `agents` | `~/.agents/skills/study-mentor/SKILL.md` | 仅安装通用 Skill |
| `dsh` | `~/.dsh/study-studio.mcp.yml` | DSH headless `--patch` 用的 YAML 覆盖层（顶层 `- insert:`） |

`claude` 与 `codex` 还会安装 `skills/study-mentor/SKILL.md`。Windsurf 和 VS Code 只注册 MCP 服务，不写它们的扩展或设置目录。

所有路径都由 HOME 推导，不使用 `APPDATA`、`XDG_CONFIG_HOME` 等可能指向真实用户目录的外部值。这样测试或 CI 可以通过隔离 HOME 完整验证安装器，而不会碰到真实用户配置。

## 2. 常用命令

```bash
# 查看通用 stdio 配置、VS Code / Windsurf / Codex 片段
node scripts/install-universal.mjs --target=print

# 自动识别本机已存在的客户端目录，先预览
node scripts/install-universal.mjs --target=auto --dry-run

# 确认后安装
node scripts/install-universal.mjs --target=auto --yes

# 只安装指定客户端（可逗号分隔）
node scripts/install-universal.mjs --target=windsurf
node scripts/install-universal.mjs --target=vscode
node scripts/install-universal.mjs --target=windsurf,vscode

# DSH headless：先生成/预览独立 YAML 覆盖层，再按输出执行 --patch
node scripts/install-universal.mjs --target=dsh --dry-run
node scripts/install-universal.mjs --target=dsh
```

`--target=auto` 只检测已知目录；未发现时只打印手动配置入口，不会创建任何目录。检测到 `~/.dsh` 时会加入 `dsh` 目标。`--target=all` 会写入上面列出的全部已知路径，只应在你确实使用这些客户端时运行。

测试或临时 HOME 可用 `--home=<目录>` 显式覆盖 HOME；安装器仍只写入上表中由该 HOME 推导出的路径。

## 3. JSON / JSONC 安全策略

Windsurf、VS Code 等客户端的配置可能使用 JSONC（带 `//`、`/* */` 注释或尾逗号）。安装器会：

1. 用内置的 JSONC 解析器读取原文件，保留注释和所有无关键；
2. 只新增或合并 `study-studio` 条目，已有 `command` / `args` / `env` / `type` 等配置不会被整体丢弃；
3. 写入前自检：改写结果必须能重新解析出目标条目；否则不写文件；
4. 首次真正改动时生成 `<原文件>.bak.<时间戳>`，再次运行相同配置不产生新备份；
5. 使用临时文件 + 原子重命名写入，不留下半截文件。

如果文件根节点不是对象、`mcpServers` / `servers` 不是对象、条目不是对象，或文件不是可解析的 JSON/JSONC，安装器会打印 `[MANUAL]` 片段并**保持原文件不变**。此时请手动把片段合并进去；不会覆盖已有配置。

已知限制：如果 `study-studio` 条目已存在，安装器会合并它的顶层键，但该条目**内部**的注释可能被重排或丢失；条目之外的注释会保留。需要逐字保留条目内注释时，请使用 `--target=print` 的手动片段。

## 4. 安装后如何验证

```bash
# 只读检查写入结果（不会启动 MCP 服务）
node -e "const fs=require('fs'); console.log(fs.readFileSync(process.argv[1],'utf8'))" \
  "$HOME/.codeium/windsurf/mcp_config.json"   # 平台路径按上表替换
```

然后重启对应客户端，在它的 MCP / 工具列表中确认出现 `study-studio`，再调用任意只读工具（例如 `study_open_studio` 或 `study_app_state`）。

本项目测试覆盖的是安装器的路径、格式、JSONC 保留、幂等和隔离 HOME 行为；**没有逐家客户端、逐版本做真机安装验证**。各 IDE 的配置加载时机和 JSONC 容忍度以对应版本文档为准。唯一的单独实测例外是第 6 节的 **Windows DSH headless**；它不代表其他 DSH profile 或其他系统也已验证。

### Windows 宿主实测记录（2026-12-11）

Codex CLI 0.174.0-alpha.17 使用安装器生成的 TOML 启动 app-server，在临时会话列出了工作台的 42 个工具。为核对数据目录，在隔离配置的 `[mcp_servers.study-studio.env]` 中明确设置 `STUDY_DATA_DIR`，随后通过 `mcpServer/tool/call` 调用 `study_get_snapshot`，读回预先写入的随机课程标题。自定义数据目录应在宿主的 MCP 子进程环境中显式传入。

## 5. Antigravity

Antigravity 的接入以**通用 stdio MCP 配置**或仓库已有的原生扩展入口为准：

- 通用方式：在 Antigravity 的 MCP 配置里加入 `--target=print` 输出的 `mcpServers.study-studio` 条目（`command` + `args`）。
- 原生方式：仓库根目录已有 `plugin.json`、`hooks.json` 以及 `study_open_studio` 的 UI/工具入口，可作为 Antigravity 插件清单使用；具体加载方式取决于 Antigravity 版本。
- 不要声称安装器“已逐版本适配 Antigravity”：它只是写通用 stdio 配置，或使用本仓库已有的插件清单，不包含针对 Antigravity 私有 API 的逐家测试。

## 6. DSH headless（Windows 已实测）

### 6.1 先说明实测结论

2026-12-11 在 Windows 上实测：**只写 `.mcp.json` 不够**，DSH headless 不会因此加载 Study Studio。真正生效的是 `dsh headless --patch <YAML>`，而且 YAML 必须是**顶层 `- insert:`**，其列表里包含下面这条 `dsh-mcp-client` 配置：

```yaml
- insert:
    - id: mcp-study-studio
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: study
        transport: stdio
        command: 'C:\Program Files\nodejs\node.exe'
        args:
          - 'D:\my repo\study-studio\server\index.mjs'
```

其中 `command` 是 `process.execPath` 的绝对路径，`args[0]` 是仓库 `server/index.mjs` 的绝对路径。安装器用单引号包住这两个路径，空格、反斜杠和路径中的单引号都不会破坏 YAML。

同一轮实测中，DSH V4.1 Flash 通过这个覆盖层实际调用了 `study_get_snapshot`，并读出了随机课程的标题。这不是自动化测试，也不代表所有 DSH 版本/配置都成立。

### 6.2 安装器生成什么

```bash
node scripts/install-universal.mjs --target=dsh
```

安装器只创建或更新：

```text
~/.dsh/study-studio.mcp.yml
```

它**不会**修改 `~/.dsh/profiles/headless/cordis.yml`、`cordis.patch.yml`、`package.json`，也不会读取或改写 `~/.dsh/.credentials.yaml` 或任何模型 Key。覆盖层是独立文件，可重复使用；DSH 原有 profile 和凭据保持不变。

先预览而不写文件：

```bash
node scripts/install-universal.mjs --target=dsh --dry-run
```

`--target=auto` 在检测到 `~/.dsh` 时也会包含 `dsh`；隔离测试可用 `--home=<目录>` 把 `.dsh` 重定向到临时目录。

### 6.3 精确的启动命令

安装器会打印一条可直接复制的命令，形如：

```powershell
dsh headless --patch "C:\Users\你的用户名\.dsh\study-studio.mcp.yml" "调用 study_get_snapshot，读出当前课程标题并原样告诉我。"
```

如果 `dsh` 不在 `PATH`，把命令开头的 `dsh` 换成你的 DSH 启动器绝对路径；`--patch` 文件路径必须保持绝对路径。Windows 下双引号保证含空格的路径作为一个参数传入。

### 6.4 幂等与备份

- 覆盖层内容相同：不重写文件，不产生新备份。
- 覆盖层内容不同：先写 `<原文件>.bak.<时间戳>`，再用临时文件 + 原子重命名替换。
- 只管理 `study-studio.mcp.yml` 这个文件；`.dsh` 下已有的 profile、会话、缓存和凭据不会被扫描或删除。

### 6.5 实际范围（不要外推）

- 已验证：**Windows + DSH headless + `--patch` 覆盖层**，DSH V4.1 Flash 实际调用过 `study_get_snapshot`。
- 未验证：DSH 的 `web`、`tui`、`desktop`、`acp` 等其他 profile；其他 DSH 版本；macOS / Linux；通过 `.mcp.json` 或其他原生 MCP 注册入口接入。
- 因此本文只把 `--target=dsh` 的覆盖层生成与命令打印作为受支持路径，不声称其他 DSH 配置方式可用。需要其他 profile 时，请按对应版本文档自行验证，或先用 `--dry-run` 检查生成内容。

## 7. 可选工作区、台账与共享中心

这些目录只在显式配置后使用；未配置时运行时代码不会创建或读取名为字面量 `${STUDY_WORKSPACE}` 的目录。

| 能力 | 显式配置 | 未配置时行为 |
|---|---|---|
| 学习台账 | `STUDY_LEDGER_PATH=<file>` 或 `STUDY_WORKSPACE=<dir>` | `readLedger()` 返回 `null`；`updateLedgerItem()` 返回 `{ ok: false, available: false, message }` |
| 文件总线派单 | `STUDY_ENABLE_DISPATCH=1` + `STUDY_WORKSPACE=<dir>` | `getDispatchState()` 返回 `{ available: false, reason, busRoot: null, rooms: [] }`；写操作抛出可读错误 |
| 本机遥测 | `STUDY_ENABLE_TELEMETRY=1`（可选再设 `STUDY_WORKSPACE`） | 遥测工具不可用；不会扫描 workspace 下的 `runs/` |
| 服务端语音 | `DASHSCOPE_API_KEY`（可选再设 `STUDY_WORKSPACE`） | 语音服务可启动，但不会写 `runs/`；`/api/handoff` 返回 503 `available: false` |
| 共享中心 | `STUDY_ENABLE_HUB=1` + `STUDY_SHARED_HUB_URL=<file:// URL 或本地绝对路径>` | 共享工具不可用，返回未启用原因 |

`STUDY_WORKSPACE` 必须是已经展开的真实目录路径。包含 `${...}` 字面量的值会被视为未配置，避免把模板变量当成目录名创建。

`STUDY_SHARED_HUB_URL` 指向一个本地 ES 模块，不是普通网页地址；它必须导出 `auditSharedHub()` 与 `syncSharedHub()`。可以使用 `file://` URL 或本地绝对路径，`http(s)://` 会被拒绝，避免把远程 URL 当成可执行模块。未配置、模板值未展开或模块缺少导出时，共享工具返回可读错误，不会退回到字面路径。

派单、遥测和语音实现位于仓库内的 `extensions/study-dispatch`、`extensions/study-telemetry`、`extensions/study-voice`，不需要 `npm install`。核心服务懒加载它们；缺少这些目录时仍可启动、导入课程和读写学习记录，相关可选工具会返回可读错误。旧路径 `server/dispatch.mjs`、`server/telemetry.mjs`、`server/voice-bridge.mjs` 保留为兼容 re-export。

## 8. 迁移与既有内容

- 已有的 `scripts/migrate-state.mjs` 迁移流程不变：先关闭服务，再运行 `node scripts/migrate-state.mjs "旧数据目录"`。
- `--target=auto` 的检测、确认、`--dry-run` 行为保持不变，只是新增了 Windsurf / VS Code / DSH 检测；DSH 仍只写独立的 `study-studio.mcp.yml`。
- 课程、BKT/FSRS、四狼会诊、prepare/submit 账本和三节示例课程不受安装器影响。
- 安装器只在显式指定目标时写入；不会主动修改真实用户配置。测试使用隔离 HOME，不会触碰本机客户端。

## 9. 相关测试

```bash
node --test tests/install-clients.test.mjs tests/dsh-headless-install.test.mjs
node --test tests/optional-workspace.test.mjs
node --test tests/optional-packages.test.mjs
node --test tests/release.test.mjs
```

`tests/dsh-headless-install.test.mjs` 覆盖：顶层 `- insert:` YAML 形状、绝对 `process.execPath` 路径、含空格/单引号路径的 YAML 与命令行引号、`--home` 隔离、`--dry-run` 不写文件、`--target=auto` 检测、README/docs/HTML 的中文说明，以及重复安装不产生新备份、改动后只备份一次。
