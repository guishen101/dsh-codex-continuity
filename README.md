# DSH · Codex 同款模型滑块与持续功能

在 DeepSeek Harness 的模型菜单里拖动滑轨就能切换推理档位。滑轨有 **DSH 蓝** 和 **星云紫** 两套渐变配色，默认使用 DSH 蓝。拖到最右侧的 **∞ 持续** 档，模型会在同一会话里继续推进目标。

| 配色 | Max 档 | ∞ 持续档 |
| --- | --- | --- |
| DSH 蓝 | ![蓝色 Max 档](preview/desktop-max.png) | ![蓝色持续档](preview/desktop-infinity.png) |
| 星云紫 | ![紫色 Max 档](preview/purple-max.png) | ![紫色持续档](preview/purple-infinity.png) |

## 使用主题插件

从 2.1.1 开始，使用 [dsh-claude-style](https://github.com/Nwflower/dsh-claude-style) 的自定义模型菜单时，悬停或点击输入框旁的**模型名称**，滑轨会出现在模型列表下方。点击「持续设置」或右键模型名称即可设置定时、目标、预算和配色。主题旁边的 MAX 等推理按钮仍由主题管理。

已在 dsh-claude-style 0.23.4 的浅色和深色界面验证。其他主题若保留 `conversation.input.model.options` 插槽，插件也会尝试在菜单中直接展示滑轨。完全移除此插槽的主题需要另行适配。

![Claude Style 测试会话中的模型列表与持续滑轨](preview/claude-style.png)

## 来源与致谢

本插件基于 [Microqian2th/dsh-codex-effort-slider](https://github.com/Microqian2th/dsh-codex-effort-slider)（MIT 许可）二次开发，在其 Codex 风格推理档位滑轨的基础上加入 ∞ 持续档、不定时 / 定时目标与用量控制。原项目的版权声明见 [LICENSE](LICENSE)，在此致谢。

## 操作

| 入口 | 用法 |
| --- | --- |
| 面板第二行的模型名 | 打开 DSH 的原生模型搜索和列表。可用模型由已配置的服务商提供。 |
| 滑轨 | 点按或拖动预览，松手后写入档位。最右侧 ∞ 开启持续，拖回普通档暂停持续并选择该档。 |
| 顶部的档位名 | 打开滑轨配色、持续模式开关、不定时与定时、目标与用量。也可以右键底部模型按钮。 |
| 滑轨配色 | 选择「DSH 蓝」或「星云紫」后立即生效，无需点「开启持续」或「保存设置」。配色保存在当前客户端，所有会话共用，切换时不改变模型、推理档位或任务。 |
| 右上角复位 | 恢复当前模型的默认推理档位并关闭持续。 |
| 持续设置中的「DSH 原生选项」 | 进入原菜单，可访问智能体团队协作、原始档位列表和已安装的其他菜单插件。 |
| 键盘 | 滑轨有焦点时，方向键逐档调节，Home / End 跳到两端，Enter / 空格打开设置，Esc 取消拖动、返回或关闭。 |

名称跟随模型实际能力。常见档位包括自动、关闭、极低、轻度、中、高、极高、Max、Ultra。没有推理等级的模型显示默认和持续两档。插件不会向供应商提交虚构的 `persistent` 推理参数，也不会添加模型账号。

## 持续任务如何开始和结束

- **空闲会话** 启用后先待命。发出下一条真人消息时才创建目标并开始计时。关闭待命不会启动任务。
- **正在执行** 启用后接着当前任务做。也可以在「目标与用量」填写明确目标后开启。填写目标会立即启动。
- **已暂停** 重新开启会继续原目标。需要更换任务时，可以先编辑目标或在「目标与用量」清除旧目标。切换定时方式不会替换目标。
- **不定时** DSH 在空闲时自动续轮，直到模型调用 `update_goal` 完成或报告受阻、手动暂停、达到预算，或触发宿主轮次限制。新目标的上限为 256 次自动续轮。完成后开关自动关闭。
- **定时** 输入 1–10080 的整数分钟，点「开启持续」或「保存设置」。到点由服务端暂停，保留目标。中途手动暂停会冻结剩余时长。到期后可在设置里重新定时，直接拖回 ∞ 则按不定时继续。
- **Token 预算** 可留空。只计算目标运行期间的用量。DSH 在模型返回用量后检查预算，最后一次调用可能超出设定值。达到预算会暂停，先调高预算或留空再继续。
- **停止与费用** 暂停活动目标可能同时中止正在运行的轮次。持续模式会重复调用你选定的模型并使用相应额度。需要限制消耗时建议设置定时或预算。

## 安装

**从 GitHub 安装（推荐）**：在 DSH 的「插件 → 添加插件」输入：

```
github:guishen101/dsh-codex-continuity
```

**从插件市场安装**：把本仓库发布出去的 `index.json` 地址加入 DSH 的插件索引源，然后在「发现」页搜索 Codex continuity 安装。

**本地目录安装**：在「插件 → 添加插件」选择本地目录，指向本仓库根目录。已经用本地链接安装时，直接修改源码即可，不需要覆盖 DSH 安装包。

需要 DSH 的 `webServer`、`agents`、`goals`、`sessionProjections` 服务，以及原生模型目录和模型菜单插槽。

客户端在 `conversation.input.model.options` 提供菜单。在 `conversation.input.right` 只挂载不可见的会话定位节点，并给原模型按钮补上当前档位。只有识别到原生模型行时才替换弹层首页。原生列表和第三方插件仍由 DSH 维护。

服务端使用 `dsh-goal`、`dsh-goal-round-driver` 和 `dsh-tool-goal`。每个会话独立保存定时、预算和目标 ID，文件位于 `$DSH_HOME/dsh-codex-continuity/state.json`。目标正文仍由 DSH 会话存储。重新打开会话时只核对同一个目标，保留手动暂停，已超时的任务不会自动续跑。DSH 退出期间没有后台模型服务。

## 自检

使用 Node.js 22 或更新版本，在插件目录运行以下命令。测试隔离 DSH_HOME，不访问真实模型、用户对话或账户。

```powershell
node --check lib/client.js
node --check lib/index.js
node --test
```

接口由 DSH 同源认证保护。GET `/dsh-codex-continuity/api?sessionId=<id>` 返回当前状态。POST 发送 JSON，字段包含 `op`、`sessionId` 和相应选项。常用操作为 `enable`、`disable`、`configure`、`edit`、`clear`、`status` 和 `selftest`。原版 `start`、`restart`、`stop`、`setStatus` 仍可使用。修改持续方式时会沿用目标 ID 和原目标文字。

