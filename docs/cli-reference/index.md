# ItPay CLI Command Reference

读者 · 已安装 CLI 的买家。
使用时机 · 查具体命令或恢复原单。
最近核对 · 链接已核，宿主流程待验。

首次安装与 426 原位升级见[买家安装](https://github.com/itpay-ai/cli/blob/main/docs/buyers/install.md)。正式包与命令帮助决定可用参数。

本目录按需解释当前注册命令；实际参数以对应 --help、输入schema和运行时状态为准。文档不能使未实现或未装配能力可用。Services与API各自独立读取，不要求通读。

> **统一产品边界：** `itpay` 是唯一公开的 CLI 入口，`$itpay` 是对应的用户侧 Skill 调用方式。当前入口同时覆盖购买新服务、查询订单、查看经用户授权的已购内容和退款。当前公开安装包仅提供 Buyer 能力。同一CLI另有独立API命令组；两类任务的授权和业务指南不能互相替代。

企知道可以作为示例数据出现，但任何命令、字段、状态和 instruction 都不得依赖某个服务。服务差异只能来自 Catalog、Service Contract、Capability metadata 和服务端状态。

## API 独立入口

API开发者直接读 [api命令参考](api.md) 与 `itpay api --help`；无需读取下列铁路/Services页面。现有 `hub` 是同实现兼容别名。

## 使用约定

- [输出与错误合同](conventions.md)
- [Agent Type 与 Host](agent-types.md)
- 语法与结构示意中的 `<...>` 都不可执行；实际 next/recovery 只能使用当前返回的完整命令，待填字段使用 executable:false 的完整 file_content 模板。
- 所有 commerce 命令必须使用真实的 `--agent-type`，不得为刷新额度伪造类型。
- 每条命令只返回当前步骤所需事实、一条 instruction、一个首选 next；异常时最多返回两个 recovery。

## 根命令

```bash
itpay [--agent-type <agent_type>] [--version] [--help]
```

不带子命令时显示帮助并退出，不访问 Backend、不读取或修改业务状态。`--version` 只输出当前 CLI 版本；`--help` 只输出命令树。`--agent-type` 可置于子命令前或 setup 参数中，并由每个返回的 ItPay `next.command` / `recovery.command` 原样保留其规范值。

Commander 自动提供的 `itpay help [command]` 与 `itpay <group> help [subcommand]` 只显示对应帮助，语义等同于在目标命令上使用 `--help`；它们不访问 Backend、不读写本地业务状态，也没有 JSON 输出合同。

## 命令目录

### 环境与发现

- [`itpay setup`](commands/setup.md) - 一次准备设备并单独报告账号状态

- [`itpay readyz`](commands/readyz.md) - 检查后端是否可用
- [`itpay next`](commands/next.md) - 从本地保存的服务端句柄恢复下一步
- [`itpay catalog`](commands/catalog/index.md)
  - [`itpay catalog list`](commands/catalog/list.md)
- [`itpay install`](commands/install.md) - 查看指定 Agent 的安装说明
- [`itpay skill show`](commands/skill.md) - 一次读取完整内置 ItPay Skill
- [`itpay auth login / status`](commands/auth.md) - 官方登录并绑定当前已登记 Agent，继续免费查询
- [`itpay device recover`](commands/device.md) - 仅恢复运营已确认重建的 Backend registration
- [`itpay docs`](commands/docs/index.md)
  - [`itpay docs list`](commands/docs/list.md)
  - [`itpay docs show`](commands/docs/show.md)
  - [`itpay docs search`](commands/docs/search.md)

### 购物与支付

- [`itpay cart`](commands/cart/index.md)
  - [`itpay cart add`](commands/cart/add.md)
  - [`itpay cart next`](commands/cart/next.md)
  - [`itpay cart remove`](commands/cart/remove.md)
  - [`itpay cart show`](commands/cart/show.md)
  - [`itpay cart clear`](commands/cart/clear.md)
- [`itpay buy`](commands/buy.md)
- [`itpay checkout`](commands/checkout.md)
- [`itpay pay`](commands/pay.md)
- [`itpay order`](commands/order.md)
- [`itpay orders`](commands/orders.md)

### 退款

- [`itpay refund`](commands/refund/index.md)
  - [`itpay refund create`](commands/refund/create.md)
  - [`itpay refund list`](commands/refund/list.md)
  - [`itpay refund get`](commands/refund/get.md)
  - [`itpay refund watch`](commands/refund/watch.md)
  - [`itpay refund cancel`](commands/refund/cancel.md)

### 服务反馈

- [`itpay feedback`](commands/feedback/index.md)
  - [`itpay feedback submit`](commands/feedback/submit.md)

### 跨平台已购内容

- [`itpay vault`](commands/vault/index.md)
  - [`itpay vault list`](commands/vault/list.md)
  - [`itpay vault access`](commands/vault/access.md)
  - [`itpay vault read`](commands/vault/read.md)

### 通用服务执行

- [`itpay services`](commands/services/index.md)
  - [`itpay services run`](commands/services/run.md)
  - [`itpay services start`](commands/services/start.md)
  - [`itpay services invoke`](commands/services/invoke.md)
  - [`itpay services action`](commands/services/action.md)
  - [`itpay services purchase`](commands/services/purchase.md)
  - [`itpay services quote`](commands/services/quote.md)
  - [`itpay services checkout`](commands/services/checkout.md)
  - [`itpay services list`](commands/services/list.md)
  - [`itpay services get`](commands/services/get.md)
  - [`itpay services next`](commands/services/next.md)
  - [`itpay services page`](commands/services/page.md)
  - [`itpay services read-result`](commands/services/read-result.md)
  - [`itpay services events`](commands/services/events.md)


- [Run a published service](commands/services/run.md)

- [`itpay aftercare`](commands/aftercare.md)
