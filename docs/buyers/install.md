# 安装、原位升级与恢复

生产安装和原位升级使用同一条命令：

```sh
npm install -g @itpay/cli@latest
itpay --version
```

在原 npm prefix 执行，保留已有 profile 和设备。用 `npm view @itpay/cli@latest version` 核对当前生产版本。


读者 · 买家和宿主操作者。
使用时机 · 首次使用或遇到版本退役。
最近核对 · 链接已核，宿主流程待验。

从目标环境的官方 /agent 打开当前渲染安装说明。dev 使用其固定的 npm next 安装入口，正式环境使用其公开入口。允许执行命令的宿主保留同一个启动器、实际 Backend 与私有 state。完成后在该启动器运行版本查询并确认账户。

| 布局 | 怎么处理 |
|---|---|
| 未安装 | 按当前 /agent 的新装分支设置宿主允许的持久前缀，安装后记录启动器路径 |
| 官方本地前缀 | 已兼容则继续使用。426 后按 /agent 的原位升级说明指向原前缀、原启动器与原 state |
| npm global prefix | 426 后用 /agent 的 global-prefix 分支按原 npm 安装方式升级原绝对前缀。裸全局 bin 的默认环境可能不同，先核原 dev 环境选择 |

保留原 profile，版本检查后先读原账号，再按原 profile 查已有任务。不同布局的真实升级属于待验收场景。命令及参数见[命令索引](../cli-reference/index.md)，发行规程见[发布说明](../RELEASE.md)。

## 包内指引验证状态

| 指引 | 验证状态 |
|---|---|
| [Services Skill](../../skills/itpay/SKILL.md) | 链接已核，宿主流程待验 |
| [API Skill](../../skills/itpay-api/SKILL.md) | 链接已核，宿主流程待验 |
| [包内安装主题](../agent/buyer/install-and-setup.json) | 链接已核，宿主流程待验 |
