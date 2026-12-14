# macOS / Linux 原生音频可选后端

[返回 README](../README.md) · [客户端安装说明](install-clients.md)

本文件对应开源路线图中的「补齐 macOS / Linux 麦克风录音后端适配」。实现位于
`extensions/study-voice/index.mjs`、`extensions/study-voice/audio-posix.mjs` 和
`extensions/study-voice/audio-wav.mjs`；`server/voice-bridge.mjs`、`server/audio-posix.mjs`、
`server/audio-wav.mjs` 保留为兼容 re-export。没有新增 npm 依赖，也不会安装守护进程。

> **状态边界**：macOS / Linux 录音与播放后端**已实现**，并通过伪子进程自动测试；
> **尚未在真实 macOS / Linux 硬件上验收**。自动测试不能替代「硬件待验」清单，
> 不要把测试通过写成真机可用。

## 结论

- Windows 继续使用原有的常驻 PowerShell + winmm 助手，代码路径未改。
- macOS / Linux 使用**按需启动、退出即结束**的 SoX 或 ALSA 子进程，无 shell、参数固定。
- 录音、取消、停止、全双工里的 mic/player 启停、打断时清空播放缓冲，全部复用
  `extensions/study-voice/index.mjs` 已有的 `ensureMicDaemon` / `sendMicCmd` /
  `ensurePlayerDaemon` / `sendPlayerCmd` 入口（旧的 `server/voice-bridge.mjs` 仍可导入）。
- 缺少音频程序或设备时，启动录音/播放会返回可读错误；文字学习、课程、回合等其他功能
  不受影响。
- `extensions/study-voice/audio-posix.mjs` 也实现了「迟到流丢弃」：STOP / CANCEL 之后才到达的 PCM
  不会继续送进 ASR，也不会写入 WAV；STOP 之后才到达的播放块不会重新打开播放器。

## 平台与依赖

| 平台 | 自动选择顺序 | 依赖 | 安装示例 |
|---|---|---|---|
| Windows | 原有 winmm PowerShell 助手 | PowerShell、`voice/mic-stream.ps1`、`voice/pcm-player.ps1` | 无需新增 |
| macOS | SoX | `sox` | `brew install sox` |
| Linux | ALSA（`arecord` + `aplay` 同时存在时）→ SoX | `alsa-utils` 或 `sox` | `sudo apt install alsa-utils` 或 `sudo apt install sox` |

其他可选/既有依赖：

- Node.js >= 20（仓库 `engines`）。
- `DASHSCOPE_API_KEY`：流式 ASR / TTS / 实时电话面试仍需；缺失时只能文字学习。
- `FFMPEG_PATH` / `ffmpeg`：仅用于既有的批量 ASR 回退和长录音分片，不是录音/播放的必需项。
- 不需要安装 npm 包，不需要 launchd、systemd、cron 或任何常驻音频服务。

## 固定命令与数据格式

所有命令通过 `child_process.spawn(command, args, { shell: false })` 启动。没有 shell
拼接，也没有把用户输入拼进命令行。

### 录音（16 kHz / 16-bit signed / mono / raw PCM）

macOS / Linux SoX：

```text
sox -q -d -t raw -r 16000 -e signed-integer -b 16 -c 1 -L -
```

Linux ALSA：

```text
arecord -q -t raw -f S16_LE -r 16000 -c 1 -
```

采集进程把 raw PCM 写到 stdout。Node 侧同时做两件事：

1. 计算 RMS 音量，向现有 `handleMicPcmLine` 发送 `PCM:<0-100>:<base64>` 行；
2. 追加到录音 WAV（`extensions/study-voice/audio-wav.mjs`，旧路径 `server/audio-wav.mjs` 仍可导入），STOP 时回填 RIFF/WAVE 头。

WAV 与 Windows 助手保持一致：16 kHz、单声道、16-bit PCM、44 字节头。

### 播放（服务端给定采样率，通常 24 kHz）

macOS / Linux SoX：

```text
sox -q -t raw -r <rate> -e signed-integer -b 16 -c 1 -L - -d
```

Linux ALSA：

```text
aplay -q -t raw -f S16_LE -r <rate> -c 1 -
```

`<rate>` 来自现有 TTS / 实时面试协议（`BEGIN 24000`），不是任意用户参数。PCM 块写入
播放进程 stdin。`STOP` 直接结束进程，以清空已排队的音频（打断/挂断），之后到达的块被忽略。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `STUDY_AUDIO_BACKEND` | `auto` | `auto`、`sox`、`alsa`、`off`。`off` 禁用本机音频，文字学习照常。 |
| `STUDY_SOX_CMD` | `sox` | SoX 可执行文件路径或命令名。 |
| `STUDY_ARECORD_CMD` | `arecord` | ALSA 录音命令。 |
| `STUDY_APLAY_CMD` | `aplay` | ALSA 播放命令。 |
| `DASHSCOPE_API_KEY` | 无 | 既有语音能力开关；无 Key 时仍可文字学习。 |
| `FFMPEG_PATH` | `ffmpeg` | 既有批量 ASR 回退/分片用。 |

这些变量已经列在仓库根目录的 `.env.example` 中；默认值不变。

`auto` 规则：

- macOS：使用 SoX。
- Linux：`arecord` 和 `aplay` 同时存在时用 ALSA；否则回退 SoX。
- Linux 只缺其中一个 ALSA 程序时不会强行用 ALSA，会尝试 SoX。

## 启动、停止与失败语义

- `warmUpMicDaemon()` 在 macOS/Linux 上是空操作；预检不会启动任何音频进程。
- `ensureMicDaemon()` / `ensurePlayerDaemon()` 只做可执行文件存在性检查，不启动进程。
- 第一次 `START <wav>` 才启动录音进程；第一次 `BEGIN <rate>` 才启动播放进程。
- `STOP` / `CANCEL` 结束录音进程；`STOP` 结束播放进程。不会留下后台守护。
- 录音进程启动后若在短暂启动窗口内退出，会把 stderr 最后几行转换成中文错误
  （录音设备不可用 / 播放设备不可用），并清理空 WAV。
- 程序缺失：`未找到 SoX…`、`未找到 ALSA…`，附带安装提示；不会抛出未捕获异常。
- 设备缺失/被占用：`录音设备不可用…` / `播放设备不可用…`；调用方收到错误，
  但 `getVoiceStatus()`、`pollLiveTranscript()` 和文字学习仍正常。
- 录音文件创建失败：返回「无法创建录音文件」，不会覆盖其他课程数据。

## 安全与生命周期

- 无 shell、固定参数、服务端生成的临时 WAV 路径。
- 每个录音/播放会话一个短生命周期子进程；没有系统级 daemon、launch agent、systemd unit。
- 进程退出、STOP、CANCEL、后端 dispose 都会清理文件和 stdin。
- 迟到数据（进程停止后仍从管道到达的 PCM）由状态位丢弃，不写入 ASR/WAV/播放器。
- 录音写入磁盘失败时，流式 ASR 仍可继续工作；错误会在 WAV 写入结果里记录。

## 自动验证（已跑）

测试只使用伪子进程和伪 WebSocket，**不真实录音、不访问音频设备、不安装软件**：

```bash
node --test tests/audio-posix.test.mjs tests/audio-voice-bridge.test.mjs
```

如果本机沙箱阻止 Node 测试运行器用管道启动子进程（例如出现 `spawn EPERM`），
可在本机改为：

```bash
node --test-isolation=none --test tests/audio-posix.test.mjs tests/audio-voice-bridge.test.mjs
```

当前自动验证覆盖：

- macOS SoX、Linux ALSA、Linux SoX 的自动选择，以及强制 `sox` / `alsa` / `off`。
- 固定参数、`shell` 未启用、stdio 约定。
- 录音 START → PCM 音量行 → STOP：WAV RIFF 头、data 大小、PCM 内容正确。
- START → CANCEL：进程被杀、部分 WAV 删除。
- 无设备：启动失败返回可读错误、空 WAV 被清理、之后可再次 START。
- 缺少程序：在 spawn 之前失败，并给出安装提示。
- 迟到 PCM：STOP/CANCEL 后不再进入 ASR，也不再增长 WAV。
- 播放 BEGIN → 写 PCM → STOP：进程被杀、缓冲清空、迟到块被忽略；之后可重新 BEGIN。
- 无播放设备：BEGIN 返回可读错误。
- `voice-bridge` 公共入口：`startMicRecording` / `cancelMicRecording` / 状态与文字回退。
- 全双工：`startInterviewCall` 启动真实入口下的 mic/player（伪进程），麦克风 PCM
  进入伪实时 WebSocket，播放 PCM 进入播放器；`speech_started` 清空播放；
  挂断停止 mic/player。

上述结果对应 `tests/audio-posix.test.mjs` 与 `tests/audio-voice-bridge.test.mjs` 的 12 项测试。
这些测试全部使用伪子进程和伪 WebSocket，**没有真实录音、播放或设备访问**。

## 硬件待验（未在本轮自动验证）

以下必须在真实 macOS / Linux 机器上人工确认，伪进程无法覆盖：

- macOS 14/15（Apple Silicon 与 Intel）：系统「麦克风」权限弹窗/TCC、默认输入设备、
  SoX 是否能看到内置麦克风、蓝牙耳机输入。
- Linux（Ubuntu 22.04/24.04，x86_64/arm64）：ALSA 默认设备、PipeWire/PulseAudio 兼容性、
  USB 麦克风、HDMI/蓝牙输出、设备被占用时的报错。
- 真实环境下的全双工回声/啸叫、打断延迟、扬声器与麦克风同时工作的稳定性。
- 超过 4 分钟录音的自动停止、WAV 封存与既有分片 ASR 回退。
- 拔插设备、切换默认设备、系统睡眠恢复后的行为。
- Windows：原有 winmm 路径未改动，但本轮同样没有在真实 Windows 音频设备上重跑录音回归；
  现有 Windows 行为保持原实现。

## 排障

1. 确认程序存在：`sox --version`，或 Linux 上 `arecord -l` / `aplay -l`。
   如果从 Finder / 桌面图标启动时找不到 Homebrew 的 SoX，可设置
   `STUDY_SOX_CMD=/opt/homebrew/bin/sox`（Intel Mac 常用 `/usr/local/bin/sox`），
   或把 Homebrew 的 `bin` 加进启动环境的 `PATH`。
2. 确认默认设备：macOS「声音 → 输入/输出」；Linux `pactl info` 或 `alsamixer`。
3. 只想文字学习：设置 `STUDY_AUDIO_BACKEND=off`，或直接不配置音频程序。
4. 设备被占用：关闭会议软件/浏览器标签后重试。
5. macOS 首次录音没有权限：在「系统设置 → 隐私与安全性 → 麦克风」中允许终端/启动器，
   然后重启 Study Studio。
6. 播放有声音但录音为空：检查默认输入设备，不要只看输出设备。

## 与路线图的关系

本实现完成路线图中「补齐 macOS / Linux 麦克风录音后端适配」一项。Windows 行为、
可选能力门禁、无需安装守护、仅按需调用这四点保持不变；真实硬件结论以「硬件待验」
清单为准，不把伪进程测试当成实机验收。
