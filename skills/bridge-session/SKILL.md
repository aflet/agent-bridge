---
name: bridge-session
description: Open the inline Agent Bridge conversation settings card to change this conversation's engine, model, reasoning effort, agent teams, output folder or paused delegation with user confirmation.
---

# 会话配置

用户调用 `/bridge-session`，或在对话中口头要求修改当前会话的执行引擎、模型、推理等级、团队协作、最大输出 Token、产物目录、自定义别名或暂停委托时，调用 `opencode_session_config` 打开内联会话配置卡片。

单独输入 `/bridge-session` 查看本会话的当前配置。用户说出了改动时必须用 `proposedOverrides` 预填具体字段，例如切到 Claude Opus 传 `{"engine":"claude","claudeModel":"opus"}`，切到 Harness 传 `{"engine":"dsh"}`，暂停委托传 `{"paused":true}`，恢复委托传 `{"paused":null}`，恢复继承传 `{"reset":true}`。只填写用户要求的字段。若意图不清，先询问，不要把只读问题或单次任务的引擎选择解释成持久修改。

用户口头要求套用某个命名预设时，同样只调用 `opencode_session_config` 并传入 `proposedPresetId` 或 `proposedPresetName`，由工具展开为待确认建议并弹出内联确认卡片，绝不直接写盘。

- 工具只读取当前会话的权威配置并返回待确认建议和内联确认卡片，绝不直接写盘。
- 等待用户在卡片中点击「确认应用到本会话」后才生效；不要替用户确认，也不要自行改写 `conversations/` 等插件数据文件。
- 用户点击确认后，卡片会切换为已生效态并提供「撤销修改」；聊天卡不自动保存。手动编辑仅在插件的「设置 → 会话配置」页自动保存。
- 如果用户只是询问当前配置或如何修改，直接说明或打开配置卡片，不要声称已经修改成功。
