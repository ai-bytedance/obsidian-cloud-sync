# Cloud Sync 云盘同步插件

将 Obsidian 的笔记、图片和附件同步到你自己的云盘。支持多云盘同步、文件内容加密和冲突恢复。

[![GitHub Release](https://img.shields.io/github/v/release/ai-bytedance/obsidian-cloud-sync)](https://github.com/ai-bytedance/obsidian-cloud-sync/releases/latest) [![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE) · [插件市场](https://community.obsidian.md/plugins/cloud-sync) · [详细使用指南](docs/guide.md) · [更新日志](CHANGELOG.md)

> **2.0.0 升级提醒：** 新版不迁移 1.x 凭据、同步记录或旧加密文件。请先备份本地及云盘数据，保留原版本和加密密钥，并使用独立同步目录。当前仍在持续验证阶段，建议先在测试 Vault 中试用。

![Cloud Sync 2.0 同步概览](docs/images/overview.jpg)

## 核心功能

- 双向同步、仅上传、仅下载；支持手动、定时和文件变更触发。
- 全局及独立云盘策略，支持选择性同步、增量比较和同步预览。
- 冲突备份、文本比较、手动合并及恢复副本。
- 可选 AES-256-GCM 文件内容加密及独立的本地凭据保护。
- 同步进度、任务记录、取消操作和批量删除保护。

## 支持的云盘

| 云盘 | 配置方式 |
| --- | --- |
| WebDAV | 服务器地址、用户名、密码（支持坚果云、Nextcloud） |
| GitHub | 仓库、Token、分支 |
| Google Drive | 自建 OAuth 客户端或手动令牌（移动端使用手动凭据） |
| OneDrive | 自建 OAuth 客户端或手动令牌（移动端支持设备码） |
| iCloud Drive | 系统已同步且下载到本地的目录，仅桌面端 |

五种云盘均已接入同步引擎；自动化测试已通过，完整真实云账号及移动端验收仍在进行中。

![五种云盘设置](docs/images/providers.jpg)

## 安装与使用

要求 Obsidian 1.10.3 或以上。

1. 在 Obsidian 的「设置 → 第三方插件」搜索 **Cloud sync**，安装并启用。
2. 若社区目录尚未更新至 2.0.0，可从 [GitHub Releases](https://github.com/ai-bytedance/obsidian-cloud-sync/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`，放入 Vault 的 `.obsidian/plugins/cloud-sync/`，重新加载并启用插件。
3. 打开插件设置，阅读并确认备份要求，然后选择云盘并填写配置。
4. 点击「测试连接」，再通过「预览同步」核对文件变更，确认后同步。
5. 首次同步验证成功后，再按需开启自动同步和删除传播。

### 常用配置

- **WebDAV：** 填写完整服务器 URL、用户名、密码和可选同步路径；坚果云使用应用密码。
- **GitHub：** 仓库使用 `owner/repo` 格式，选择已有分支（默认 `main`），Fine-grained PAT 仅授权目标仓库的 Contents 读写和 Metadata 读取。GitHub 不同步空目录。
- **Google Drive / OneDrive / iCloud：** 查看 [详细配置步骤及限制](docs/guide.md#配置)。

![GitHub 仓库配置](docs/images/github.jpg)

### 高级设置

在独立的「高级」区配置加密、凭据保护、同步方向、冲突处理及文件过滤。自动同步和删除传播默认关闭。启用加密前应备份文件及密钥；文件名和路径不会加密。测试连接只验证读取能力，写入权限需通过实际同步确认。

![高级安全设置](docs/images/security.jpg)

更多界面：[首次配置](docs/images/first-run.jpg) · [同步选项与删除保护](docs/images/sync-options.jpg)。以上均为 2.0.0 实际运行截图，使用空白演示 Vault，未填写真实凭据。

## 隐私与权限

- 插件开源免费，使用云盘需对应服务账户；第三方服务可能收费或限制配额，捐赠完全自愿。
- 同步时将相关笔记、附件及必要元数据发送至你配置的 WebDAV 服务、GitHub API、Google Drive API 或 Microsoft Graph；授权时访问对应 OAuth 服务，桌面授权使用临时本机回调。
- iCloud 功能仅访问用户明确指定的 Vault 外部目录，以便利用系统同步。凭据保存在设备的 Vault 专属本地存储，可选加密保护。
- 不包含遥测、广告或自行下载更新。详细的数据处理方式及安全限制见 [使用指南](docs/guide.md#隐私网络和权限)。

## 开发与反馈

欢迎通过 [Issues](https://github.com/ai-bytedance/obsidian-cloud-sync/issues) 反馈问题或提出建议。源码构建与测试需要 Node.js 20 或以上：`npm ci`、`npm test`、`npm run test:loopback`、`npm run build`。更多内容见 [使用与开发指南](docs/guide.md)。

## 捐赠支持

如果 Cloud Sync 对你有帮助，欢迎自愿支持开发。捐赠不会影响插件功能的使用。

<img src="https://github.com/user-attachments/assets/4f302ecd-b8ea-4930-9980-35b8943ddb0e" alt="捐赠二维码" width="420" />
<img src="https://github.com/user-attachments/assets/1a6d5d0c-4714-41e5-b0fe-363b86761c8a" alt="原项目支持二维码" width="220" />

License: [MIT](LICENSE).
