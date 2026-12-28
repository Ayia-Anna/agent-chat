# 待办

[完整功能差距与 T01～T22 验收清单](docs/feature-audit.md)

[0.2 版已实现范围](docs/workbench-0.2.md)

[本轮实测和限制](docs/recovery-r101.md)

[项目与新对话邀请的实现、验证和后续改进优先级](docs/project-session-orchestration.md)

- [x] Windows 隐藏窗口、托盘开机启动、安装、回滚、卸载隔离测试。新增发布签名构建选项、托盘 HTTPS 更新和签名验证。
- [x] 通用 ACP 拒绝、60 秒过期、中断实测。使用真实 OpenCode ACP 进程和本地模型夹具，未据此宣称 Kimi 或 DSH 已通过。
- [x] 多文件工作树、中文同义改写判重、群专属原生对话限制。
- [x] Antigravity 已取单未回执时终止后台，恢复后三方完成圆桌讨论。

**环境相关验收**　当前未配置正式签名证书或更新站点。受无桌面控制要求限制，未实测可见窗口的拖动和贴靠。Kimi 需要登录，DSH 未安装。

- [ ] OpenCode 原生生图成功回传验收

  OpenCode 2.5.1 的 generate_image 能创建后台任务，但 opencode/muse-image-2.0 返回 Invalid credential。工作台配对和文本文件回传已通过。直接指定聊天模型 ark-code-latest 则返回 422 UnsupportedModelError。

  1. 在 OpenCode 中配置有生图权限的提供方及图像模型，先确认原生生图成功。凭据只保存在提供方配置中。
  2. 在真实群中启用「原生产物」，让同一会话生成一张图片和一个文本文件。按 jobID 核对异步结果。
  3. 验收群内图片仅出现一次，预览和下载可用，文本文件完整。失败时保留同轮文件并提示失败，不自动重试或重复扣费。

  [已有实测记录](docs/chat-layout.md)
