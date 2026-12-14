# Study Studio — 跨 AI 学习工作台

## 第一次使用 · v1.1.0

1. 在 [发行页](https://github.com/cyf200551-cyber/study-studio/releases/tag/v1.1.0) 下载 `Study-Studio-1.1.0.zip` 和 `SHA256SUMS.txt`。在下载目录打开终端，Windows 用 `Get-FileHash .\Study-Studio-1.1.0.zip`，macOS 用 `shasum -a 256 Study-Studio-1.1.0.zip`，Linux 用 `sha256sum Study-Studio-1.1.0.zip`。逐位比对校验值，不同就停止。
2. 解压到长期保留的可写目录，在含 `package.json` 的文件夹打开终端。安装 Node.js 24（含 npm），运行 `node -v`。缺少 pnpm 时运行 `npm install -g pnpm@10.32.1`，再用 `pnpm -v` 确认版本。首次安装需要联网下载依赖。
3. 运行下面两条命令。ZIP 已含页面，试用无需接入 IDE、麦克风或模型。**已有学习记录的用户先读下方升级说明。**

```sh
pnpm install --frozen-lockfile
node server/index.mjs --web-only --port=0
```

打开终端打印的本机地址。点击「载入示例课程」，进入《思考与表达入门》，在「笔记」写一条反例并保存，刷新确认还在。按 Ctrl+C 停止，下一次只需重复启动命令并打开新地址。

**接入 IDE**　以 VS Code 为例，先运行 `node scripts/install-universal.mjs --target=vscode --dry-run` 核对路径，然后运行 `node scripts/install-universal.mjs --target=vscode --yes`。重载窗口，按客户端提示信任并启动 study-studio，在支持 MCP 的聊天中请求调用 `study_get_snapshot` 读取课程。宿主模型可能计费。其他客户端见[配置表](docs/install-clients.md)。

## 升级、回退与卸载

- 关闭所有使用该档案的网页服务、语音服务和 MCP 进程。备份整个学习目录、客户端配置和个人修改过的技能，留下旧程序目录。下载新版到另一个目录，校验并安装依赖。先核对[学习进度目录](#学习进度存在哪里)，需要时将旧记录迁移到空目录。迁移脚本只复制 `study-state.json`，外部台账和素材另行保留。
- 用新版安装器重新接入原客户端，确认启动路径、端口和数据目录，重载后检查课程与笔记。不要同时用两个版本写同一份数据。
- 回退时先停服务，另存升级后新增的记录，再恢复升级前的配置、技能和数据副本，启动原版本。新版本写过的档案不保证向下兼容。
- 卸载时只移除本次新增的 study-studio 服务项、study-mentor 技能或 DSH 覆盖文件。已有同名项请从备份恢复，保留其他客户端改动。重载确认服务已移除后可移走程序目录。学习记录单独保留，若曾在程序目录下存档先移出。

## 数据与费用

本地记录是未加密的 JSON，可能包含课程、笔记、提示词与回答。勿提交档案、密钥、配置备份或无传播权的教材。Web 仅监听本机，请勿转发端口。只接入可信宿主，授权的客户端可读取学习内容。导入材料按不可信文本处理。

模型、会诊、语音和宿主请求可能把上下文或音频发送给所选服务并产生费用。浏览器听写也可能使用云服务。仅本地试用时不要配置厂商密钥，不开启可选集成，不授予麦克风权限。若环境已有 DashScope 密钥，可显式设置 `STUDY_ENABLE_VOICE=0` 和 `STUDY_ENABLE_INTERVIEW=0`。遥测、共享和派单的开关见下文。

## 常见问题

- 找不到命令时重新打开终端核对 Node 和 pnpm 版本。PowerShell 拦截脚本时可用 `npm.cmd` 和 `pnpm.cmd`。依赖安装失败先核对网络、当前目录和锁文件，避免删除锁文件。
- 网页打不开时检查进程是否仍在，用 `--port=0` 重启并打开新地址。工具未出现时检查配置的绝对路径与客户端日志，重载并启动 MCP。
- 记录为空时先停止写入，核对各入口的 `--data_dir` 和 `STUDY_DATA_DIR`，不要把空档案覆盖到旧目录。语音不可用时可先使用文字练习，见[音频排障](docs/audio-platforms.md)。

项目代码采用 [MIT](LICENSE)。发行包内的第三方代码保留[各自许可](THIRD_PARTY_NOTICES.txt)。许可证不授予任何外部课程、模型服务或商标的使用权。查看[版本变化](CHANGELOG.md)。

## 让你的 AI 帮你安装

把下面这句话和本仓库链接发给能操作你电脑的 AI 助手，例如 Codex 或 Claude Code。

> 请帮我安装这个学习工作台。先读仓库根目录的 INSTALL_FOR_AI.md，只接入我当前使用的客户端，保留已有配置和学习记录。装好后实际测试，告诉我怎么打开、怎么开始第一课。仓库地址：https://github.com/cyf200551-cyber/study-studio

**给执行安装的 AI**　请先读 [安装与验收说明](INSTALL_FOR_AI.md)。需要本机文件和终端权限。只能聊天的 AI 可以讲解步骤，无法直接安装到你的电脑。没有可接入的客户端时，也能用本地浏览器打开工作台。

一个支持 **MCP Apps 侧边栏 + 独立本地 Web 面板** 双模运行的 AI 学习工作台，可接入 Antigravity、Claude Code、Codex、Cursor、Windsurf、VS Code、Orca 等工具，共用同一份学习进度、复习队列与宿主回合账本。

## 核心特性

1. **逐概念 BKT 掌握度 + FSRS-5 启发式复习**：每节课拆成知识组件（KC），答题/复述实时更新掌握度，≥90% 自动毕业进入复习队列。
2. **四段式导师教学法**：先测再讲 → 最小例子与大白话类比 → 变体检验 → 卡点记录与错题回流。
3. **宿主回合持久幂等交接**：`prepareTurn` 把路由、课时上下文、提示词和幂等键落盘；`submitTurn` 只接受一次有效提交。进程重启、重复调用、并发重试都返回同一结果，不重复写入；可选 `expectedRevision` 乐观锁会在并发改写时返回 `TURN_REVISION_CONFLICT`。
4. **顶栏显式模型路由 + 真实问答**：宿主模型、DeepSeek/DSH、Qwen、GLM、Kimi 或自定义路由在顶栏明确显示并持久化。选中非 host 路由后，学习问答和文字面试可由服务端真实调用该模型；页面只传路由别名，端点与凭据不出服务端。未配置凭据的路由禁用；不会静默回退到别的模型。
5. **四狼教子多模型会诊**：既支持手动四回合会诊，也支持一键真实会诊：显式选两个不同的已配置模型做独立评审、再选一个汇总者，固定 2 评审 + 1 汇总。每个模型的评语和失败原样展示；失败不重试、不换路由，也不伪造合并结论。
6. **综合面试 Tab**：电话面试、文字面试与按键说话三条练习线。电话面试是可选能力，未启用时按钮只读；文字面试在选中非 host 路由时真实调用服务端模型；按键说话使用浏览器听写 + 本机 `speechSynthesis` 播报，取消按钮立即中止听写/播报。电话面试取消按会话 ID 生效，迟到事件不会污染新通话。
7. **可取消、可重试去重的模型运行**：每个真实模型调用返回 `runId`，支持 `poll` / `cancel`；同一 `idempotencyKey` + 相同请求返回同一运行，不重复花费；超时会终止请求并标记 `timed_out`。
8. **可选能力门禁**：遥测、DSH 导入、文件总线派单、共享中心、服务端语音、电话面试、四狼会诊均有明确开关；UI 隐藏或置灰，服务端返回可读原因。独立 Web 阶段保持「文件总线派单 / 共享中心」为 MCP-only。
9. **跨 AI 双模面板**：MCP Apps 宿主内原生侧边栏；其他环境自动托管在 `http://127.0.0.1:18923`，界面与数据一致。

## 文档入口

- [交互说明书](study-studio-guide.html)：离线 HTML，演示安装、打开工作台、学一节课、到期复习、显式路由、四狼会诊和综合面试。
- [客户端安装说明](docs/install-clients.md)：Claude Code / Codex / Cursor / Windsurf / VS Code / Antigravity / DSH 的配置路径、JSONC 安全策略和安装后验证；DSH headless 使用独立 YAML `--patch` 覆盖层。
- [macOS / Linux 音频后端](docs/audio-platforms.md)：SoX / ALSA 依赖、固定命令、失败语义、自动测试范围，以及**真实硬件待验清单**。

## 快速开始

使用 Node.js 20 或更高版本和 pnpm 10.32.1。所有命令在仓库根目录执行。升级前先核对旧客户端的 `--data_dir` 和 `STUDY_DATA_DIR`，需要迁移时请在首次启动前执行下文的迁移步骤。

```bash
pnpm install --frozen-lockfile
pnpm run build:ui
node scripts/install-universal.mjs --target=print
```

自动接入可运行 `node scripts/install-universal.mjs --target=auto`。安装器支持 Claude Code、Codex、Cursor、Windsurf、VS Code 的 MCP 配置，通用 Agents 的 Skill（只复制 `SKILL.md`），以及 DSH headless 的独立 YAML 覆盖层；它会列出检测到的目标，确认后写入并备份原配置。添加 `--dry-run` 可预览目标，非交互安装使用 `--yes`。逐客户端路径和限制见 [客户端安装说明](docs/install-clients.md)。

### DSH headless（Windows 已实测）

DSH headless 接入与上面的 JSON 配置不同：2026-12-11 在 Windows 实测，只写 `.mcp.json` 不够，必须用 `dsh headless --patch <YAML>`，且 YAML 顶层为 `- insert:`。安装器只生成 `~/.dsh/study-studio.mcp.yml`，不改现有 profile 和凭据：

```powershell
node scripts/install-universal.mjs --target=dsh --dry-run
node scripts/install-universal.mjs --target=dsh
# 按安装器输出执行，例如：
dsh headless --patch "C:\Users\你的用户名\.dsh\study-studio.mcp.yml" "调用 study_get_snapshot，读出当前课程标题。"
```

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

实际验证范围仅限 **Windows DSH headless**：DSH V4.1 Flash 通过该覆盖层实际调用了 `study_get_snapshot` 并读出随机课程标题；DSH 的 web / tui / desktop / acp 等其他 profile、其他版本和 macOS/Linux 均未验证。`--target=auto` 检测到 `~/.dsh` 时会包含 `dsh`，`--home=<目录>` 可把测试隔离到临时目录。

单独启动 Web 面板：

```bash
node server/index.mjs --web-only
# 打开 http://127.0.0.1:18923
```

以终端显示的实际地址为准。重复启动会核对学习目录，同一目录的第二个 Web 进程提示复用后退出。端口被其他服务或另一份档案占用时，用 `node server/index.mjs --web-only --port=0` 自动选择空闲端口。MCP 仍可单独工作。

服务退出后，重新执行相同启动命令，或让仍在线的 MCP 客户端调用 `study_open_studio` 重新打开。使用相同目录和端口时，原网页能在下次请求时更新会话。若端口改变，请打开新地址。编辑笔记时会暂停后台刷新，断线后先核对是否已保存，再决定是否重试。

## 显式模型路由

顶栏的「🛣️ 路由」选择会写入 `study-state.json` 的 `modelRouting.selectedRouteId`。`study_prepare_turn`、四狼回合以及宿主提示都会带上该路由。

| 路由 ID | 标签 | 可用条件 | 默认模型 |
|---|---|---|---|
| `host` | 宿主模型 | 始终可用 | 当前 MCP 宿主模型，服务端不拨号 |
| `dsh` | DeepSeek / DSH | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `qwen` | Qwen 千问 | `DASHSCOPE_API_KEY` | `qwen-plus` |
| `glm` | GLM 智谱 | `GLM_API_KEY` | `glm-4.6` |
| `kimi` | Kimi | `MOONSHOT_API_KEY` | `kimi-k3` |

自定义路由通过 `STUDY_MODEL_ROUTES`（JSON 数组）配置，只保存 `credentialEnv` 名称，不保存密钥：

```json
[
  {
    "id": "local1",
    "label": "本地 Ollama",
    "kind": "local",
    "model": "qwen2.5",
    "baseUrl": "http://127.0.0.1:11434/v1"
  }
]
```

显式选择的含义：如果顶栏选中的 API 路由缺少凭据，`prepareTurn` 会报错并说明缺哪个环境变量，而不是悄悄改用宿主模型。真实模型入口同样只接受路由别名（如 `dsh`、`local1`），绝不接受页面传入的 URL 或 API Key。

## 真实模型调用入口（服务端拨号）

以下操作都必须由用户在界面中显式点击，或在 MCP 对话中显式传入路由别名。页面只传别名；`baseUrl`、`credentialEnv` 和密钥都只在服务端解析。

| 入口 | UI | 服务端工具 | 行为 |
|---|---|---|---|
| 学习问答 | 课程页「🤖 向所选模型提问」 | `study_app_ask` | 非 host 路由真实调用所选模型并落一个 turn；host 路由只生成带 `turnId` 的可复制任务 |
| 文字面试 | 综合面试页「✍️ 文字面试作答」 | `study_app_interview_text`（`study_app_interview` 也支持 `text_*`） | 把题目 + 作答 + 课时上下文发给所选模型，返回评分/漏洞/下一步 |
| 真实会诊 | 会诊页「🚀 真实会诊（2 评审 + 1 汇总）」 | `study_app_council` 的 `run` | 两个不同评审 + 一个汇总；逐模型展示评语与失败 |

运行协议（三个入口一致）：

```json
// 启动
{ "name": "study_app_ask", "arguments": {
  "action": "start", "routeId": "dsh", "question": "为什么缓存会失效？",
  "idempotencyKey": "ask-2026-01-01-1", "timeoutMs": 45000
} }
// 轮询
{ "name": "study_app_ask", "arguments": { "action": "poll", "runId": "run-…" } }
// 取消
{ "name": "study_app_ask", "arguments": { "action": "cancel", "runId": "run-…" } }
```

- 返回 `run.status`：`running`、`completed`、`failed`、`cancelled`、`timed_out`。
- 同一 `idempotencyKey` + 相同请求返回同一 `runId`（`deduplicated: true`），不会重复调用模型；相同键但请求不同会被拒绝。
- 取消会 abort 正在进行的 HTTP 请求；运行级超时会 abort 并标记 `timed_out`。
- 失败会保留在该路由上作为该模型评语/错误展示，绝不重试到另一个路由，也不在后台静默换模型。
- 真实会诊的固定预算是 2 次评审 + 1 次汇总；两次评审都失败时不会再花汇总调用。

host 路由不需要任何额外 Key：界面会返回可复制的任务文本（内含 `turnId` 与提交命令）。把任务交给任意宿主/模型后，普通浏览器可在同一卡片里粘贴回答并「人工回填」，或调用 `study_submit_turn` 提交。

## 宿主 prepareTurn / submitTurn 契约

### 1. 准备回合

```json
{
  "name": "study_prepare_turn",
  "arguments": {
    "kind": "tutor",
    "lessonId": "study-starter:0:0",
    "prompt": "用一句话解释缓存为什么会失效",
    "routeId": "dsh",
    "idempotencyKey": "demo-prep-1"
  }
}
```

返回 `turn.id`、`turn.revision`、`routeId`、完整 `prompt`、课时上下文和 `deduplicated`。回合立即写入 `study-state.json`，因此宿主崩溃或进程重启后仍可继续。

- 同一个 `idempotencyKey` + 同样内容：返回原回合，`deduplicated: true`。
- 同一个 `idempotencyKey` + 不同内容：拒绝并提示幂等键冲突。
- 可选 `expectedRevision`：与已有回合当前 `revision` 不一致时拒绝，返回 `TURN_REVISION_CONFLICT`，避免并发覆盖。
- 未给 `routeId` 时使用顶栏当前选择；未给 `idempotencyKey` 时自动生成。

### 2. 提交结果

```json
{
  "name": "study_submit_turn",
  "arguments": {
    "turnId": "turn-…",
    "idempotencyKey": "demo-submit-1",
    "result": {
      "text": "缓存失效来自过期、淘汰和一致性",
      "verdict": "基本清楚",
      "score": 8,
      "strengths": ["结论先行"],
      "gaps": ["没有给反例"],
      "nextStep": "补一个雪崩反例"
    }
  }
}
```

- 完全相同结果的重复提交返回首次结果，`deduplicated: true`，不改变时间戳。
- 同一回合内容不同的第二次提交被拒绝，避免覆盖已验收结果。
- 提交成功后 `turn.revision` 递增；传入过期的 `expectedRevision` 会返回 `TURN_REVISION_CONFLICT`，提示刷新后重试。
- 进程重启、两个入口同时提交时，写入锁 + 磁盘账本保证只落一次。
- 回合只记录结果，不自动改掌握度；需要时由宿主继续调用 `study_record_answer`。

## 四狼教子会诊

`study_council_prepare` / UI 的「🐺 召集四狼」会准备四个独立回合：

| 角色 | 职责 |
|---|---|
| 🐺 断因狼 | 因果链、前提与概念边界 |
| 🐺 反例狼 | 最小反例、边界条件与反证 |
| 🐺 落地狼 | 可执行步骤、成本与失败兜底 |
| 🐺 验收狼 | 0–10 分、可测验收与下一题 |

路由分配：已选路由优先，其余可用路由依次补足；只有宿主路由时，四狼由宿主以四个不同角色提示独立完成（单模型多视角）。每只狼的回复通过 `study_submit_turn` 回传，四狼交齐后服务端本地合议，生成均分、共识、待补、分歧与下一步。

### 真实多模型会诊（2 评审 + 1 汇总）

会诊页的「🚀 真实会诊」要求显式选择：

- 评审 A 与评审 B：两个不同的、已配置凭据的非 host 路由；
- 汇总者：另一个已配置的非 host 路由（也可以与某个评审相同）。

服务端按固定预算执行 2 次独立评审 + 1 次汇总。结果逐模型展示 `routeLabel`、`model`、评语正文或失败码（例如 `HTTP_ERROR`、`TIMEOUT`）。部分失败会标记 `partial`，汇总只使用成功的评审；两次评审都失败时不会发起汇总。失败不会重试、不会改走别的路由。

### 手动四狼与宿主任务

`study_council_prepare` 仍可准备四个独立回合，供宿主按四个角色完成。UI 会为每只狼展示出诊单、路由、状态和回复粘贴框；「让宿主导师完成会诊」会生成包含四个 `turnId` 的任务，可复制到任意宿主。手动模式不拨号；只有你点击「真实会诊」并选定 API 路由时，服务端才发起模型请求。

## 综合面试与本地播报

- **电话面试**：只有设置 `DASHSCOPE_API_KEY` 且 `STUDY_ENABLE_INTERVIEW` 未关闭时可用。开始前必须确认挂断按钮可见；未启用时按钮只读，不会真实拨号。挂断会按当前 `sessionId` 停止；连接中取消会立刻拒绝启动，旧通话的迟到事件不会改写新通话。
- **文字面试**：在「✍️ 文字面试作答」中选择非 host 路由后，服务端真实调用该模型并按 0–10 分、漏洞、改进动作反馈。运行中可取消；host 路由会生成带 `turnId` 的可复制任务，普通浏览器可人工回填。
- **按键说话**：按住「🎙️ 按住说话」或空格开始浏览器听写，松开停止；识别文字可编辑后发给导师。浏览器不支持时可直接输入。
- **本地播报**：用本机 `speechSynthesis` 念出转写或评语，不产生 API 费用。
- **取消**：「🚫 取消听写」中止识别并清空；「⏹ 取消播报」调用 `speechSynthesis.cancel()` 立即停止。
- 最近面试记录保存在本机浏览器 `localStorage`，不上传。

独立「费曼口述考官」页面（可选）：运行 `node voice/voice-server.mjs`，默认打开 `http://127.0.0.1:18791`，可用 `STUDY_VOICE_PORT` 改端口。它使用同一数据目录和 `DASHSCOPE_API_KEY`；浏览器负责录音，服务端做 ASR/TTS，不安装额外守护。配置 `STUDY_WORKSPACE` 后，口述记录还可导出到工作区 `_agent-bus/rooms/voice-handoffs/` 供宿主深讲。

## 可选能力门禁

需要外部凭据、显式工作区或共享模块的能力默认关闭；核心学习、显式路由、回合交接和四狼会诊本地可用。语音/电话面试仅在配置 DashScope Key 后可用。UI 会依据服务端返回的 `capabilities` 隐藏入口或显示原因。

| 能力 | 开启方式 | 默认 |
|---|---|---|
| 核心回合/路由 | 无需配置 | 开 |
| 四狼会诊 | `STUDY_ENABLE_COUNCIL=0` 可关闭 | 开 |
| 本机音频后端 | macOS 安装 SoX；Linux 安装 ALSA 或 SoX；`STUDY_AUDIO_BACKEND=off` 可禁用 | 有依赖时自动 |
| 本机遥测 | `STUDY_ENABLE_TELEMETRY=1` | 关 |
| DSH 导入 | `STUDY_ENABLE_DSH_IMPORT=1` 或 `STUDY_DSH_STATE=…` | 关 |
| 文件总线派单 | `STUDY_ENABLE_DISPATCH=1` + `STUDY_WORKSPACE=…` | 关 |
| 共享中心 | `STUDY_ENABLE_HUB=1` + `STUDY_SHARED_HUB_URL=<本地模块 file:// URL 或绝对路径>` | 关 |
| 服务端语音 | `DASHSCOPE_API_KEY=…`，`STUDY_ENABLE_VOICE=0` 可强制关 | 无 Key 时关 |
| 电话面试 | 同上，`STUDY_ENABLE_INTERVIEW=0` 可强制关 | 无 Key 时关 |
| 本地播报 | 浏览器支持 `speechSynthesis` | 开 |

完整示例见 `.env.example`。

> 独立 Web（`--web-only` / `http://127.0.0.1:18923`）阶段只开放学习、显式模型运行、回合交接、会诊与面试等本地能力。**文件总线派单与共享中心保持 MCP-only**：即使 `STUDY_ENABLE_DISPATCH=1` / `STUDY_ENABLE_HUB=1`，本地 HTTP 桥也不会暴露这两个工具，UI 在独立 Web 模式下同样不显示入口。

## 平台与音频后端

核心学习、Web 面板、MCP 交接和文字面试在 Windows / macOS / Linux 上使用同一套代码。录音与播放按平台选择后端：

| 平台 | 后端 | 依赖 | 实现与验证状态 |
|---|---|---|---|
| Windows | 原有 winmm + PowerShell 助手 | PowerShell、`voice/mic-stream.ps1`、`voice/pcm-player.ps1` | 后端沿用原实现；本轮未重跑真实音频设备回归 |
| macOS | SoX | `brew install sox` | 后端已实现；自动测试使用伪进程，真实麦克风/扬声器待验 |
| Linux | ALSA（`arecord` + `aplay` 同时存在）→ SoX | `alsa-utils` 或 `sox` | 后端已实现；自动测试使用伪进程，真实麦克风/扬声器待验 |

macOS / Linux 按需启动短生命周期子进程，固定参数、无 shell、不安装守护进程；缺少音频程序或设备时返回可读错误，文字学习不受影响。`STUDY_AUDIO_BACKEND=auto` 为默认值，也可强制 `sox` / `alsa` 或设为 `off`。

**实现完成不等于实机验收。** 自动测试覆盖后端选择、固定命令、WAV 写入、取消、迟到 PCM 丢弃和全双工启停，但没有在真实 macOS / Linux 机器上验证系统麦克风权限、默认输入设备、蓝牙/PipeWire、回声与拔插恢复。上述硬件清单和排障步骤见 [docs/audio-platforms.md](docs/audio-platforms.md)。

## 学习进度存在哪里

MCP、独立 Web 和语音服务按同一顺序选目录：启动参数 `--data_dir=目录`、进程环境变量 `STUDY_DATA_DIR`、当前操作系统的用户数据目录。Windows 默认为 `%LOCALAPPDATA%\Study Studio`，macOS 为 `~/Library/Application Support/Study Studio`，Linux 为 `$XDG_DATA_HOME/study-studio`（通常是 `~/.local/share/study-studio`）。同一用户的各入口应使用相同设置。

**已有进度时，请在升级启动前迁移。** 先关闭正在使用数据的工作台服务，找到包含 `study-state.json` 的旧目录。旧版安装器通常使用仓库的 `data`，原生插件可能使用宿主分配的目录。运行下列命令可将旧文件原样复制到新的空目录，保留原件。目标已有记录时命令会退出。

```sh
node scripts/migrate-state.mjs "旧数据目录"
```

重新安装会保留 JSON 和常规 Codex TOML 中显式指定的 `--data_dir=` 和 `--port=` 参数。迁移后请核对每个客户端的启动参数和环境变量，统一指向新目录。继续使用原档案时，各入口都应指定同一个旧目录的绝对路径。

## 可选实现包（extensions/）

文件总线派单、本机遥测和服务端语音已拆为仓库内的私有 ESM 包，核心不再静态导入它们：

| 包 | 兼容入口 | 职责 |
|---|---|---|
| `extensions/study-dispatch` | `server/dispatch.mjs` | 文件总线派单、异构红队、交付件导出 |
| `extensions/study-telemetry` | `server/telemetry.mjs` | Orca 状态与本地模型额度/余额 |
| `extensions/study-voice` | `server/voice-bridge.mjs`、`server/audio-posix.mjs`、`server/audio-wav.mjs` | macOS/Linux 原生音频、ASR/TTS、电话面试 |

核心服务通过 `server/optional-features.mjs` 在首次使用时懒加载；包缺失或能力未启用时返回可读错误，文字学习、课程与回合等核心功能继续可用。旧路径保留为兼容 re-export，不破坏已有脚本。该隔离行为由 `tests/optional-packages.test.mjs` 验证；这些包没有 npm 依赖、安装钩子或网络下载。

## 开发与验证

```bash
node scripts/build-ui.mjs          # 等价于 pnpm run build:ui
node --test                        # 全量测试（普通开发机/CI）
node --test --test-isolation=none  # 受限沙箱中若禁止测试进程 spawn，可用此命令
node --test tests/optional-packages.test.mjs  # 可选包缺失时核心仍可启动/读写
node tests/http-integration.test.mjs   # 真实本地 HTTP 集成测试（会起临时 Web 服务）
node tests/ai-integration.test.mjs     # 本地伪模型服务上的真实模型入口测试
```

集成测试覆盖：

- 真实 Web 服务启动、会话 token、来源校验与工具 schema 校验。
- 顶栏路由持久化、未配置路由拒绝。
- 学习问答、文字面试和 2 评审 + 1 汇总真实会诊：本地伪模型服务收到真实 HTTP 请求，页面只传别名，响应不泄露 URL/Key。
- `runId` 轮询、取消、同键重试去重、运行级超时终止；评审失败原样返回且不换路由重试。
- prepare/submit 的同键复用、内容冲突拒绝、并发提交只落一次、重启后继续幂等，以及 `expectedRevision` 冲突。
- host 路由生成含 `turnId` 的可复制任务，浏览器人工回填后 `revision` 递增。
- 电话面试取消、连接中取消与迟到事件隔离。
- macOS/Linux 音频后端：SoX/ALSA 选择、固定参数、WAV 封装、取消、迟到 PCM 丢弃与全双工启停；全部使用伪子进程，不访问真实设备。
- 可选实现包隔离：核心入口只经懒加载引用 `extensions/`，删除可选包后仍能启动、导入示例课程、读课、记笔记与记录答题。
- 能力门禁：遥测/派单/语音/电话面试关闭时服务端拒绝；独立 Web 即使开启派单/hub 也保持 MCP-only；UI 构建产物包含对应入口。

测试与演示只使用本地伪模型服务和假 Key，不会发起真实电话拨号、不会发布任何内容，也不会调用真实厂商模型。

## 开源重构路线图（TODO）

- [x] 可选能力门禁：遥测、DSH 导入、派单、共享、语音、电话面试、四狼会诊均有服务端开关与 UI 反馈
- [x] 宿主 prepareTurn/submitTurn 持久幂等账本
- [x] 顶栏显式模型路由 + 四狼教子会诊
- [x] 综合面试 Tab、文字面试真实模型、按键说话本地播报与取消
- [x] 真实模型入口的可取消 `runId`、重试去重、超时终止与逐模型失败展示
- [x] 在空课程列表或「导入」页点击「载入示例课程」，开始三节思考与表达练习
- [x] 补齐 macOS / Linux 麦克风录音后端适配（SoX/ALSA；后端与伪进程测试已完成，实机验收见 [`docs/audio-platforms.md`](docs/audio-platforms.md) 的「硬件待验」）
- [ ] 在真实 macOS / Linux / Windows 音频设备上完成录音、播放、全双工与拔插/睡眠恢复回归
- [x] 将 `dispatch.mjs`、`telemetry.mjs`、`voice-bridge.mjs` 拆为完全独立的可选包（`extensions/`，核心懒加载；旧路径保留兼容 re-export）

## Credits & Inspiration

本项目在理念与部分模块上参考了 LookatStudy（BKT + FSRS 学习追踪）与 vibe-learn（四段式启发教学）等优秀开源实践，并在此基础上独立扩展了 MCP Apps + Standalone Web 双模桥接、跨 AI 一键安装器、康奈尔笔记/黑板、持久回合交接以及实时全双工语音面试工作流。
