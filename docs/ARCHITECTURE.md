# CLI 架构

读者 · 官方 CLI、包内文档与两份 Skill维护者。
使用时机 · 核模块与跨仓边界。
最近核对 · 链接已核，宿主流程待验。

[买家安装与升级](buyers/install.md) · [命令索引](cli-reference/index.md)

## 新任务入口选择

宿主允许且可执行官方固定CLI → 优先CLI → 按任务只读 Services 或 API Skill。无获准CLI能力 → 对应ItPay托管用户MCP或Hub MCP。平台强制流程/明确连接测试按实际能力执行；已受理/unknown任务保留原入口、身份、请求与权限，不因优先级重发。

## CLI详细逻辑调用

```mermaid
flowchart LR
  Agent[允许执行CLI的新任务]
  SS[Services Skill：CLI仓唯一正文]
  AS[API Skill：CLI仓唯一正文]
  subgraph CP[单个CLI进程]
    SC[Services命令与Backend HTTP client]
    AC[api六业务命令 / hub兼容别名]
    SDK[固定Hub SDK：客户端库，不是服务器]
    Journal[端点隔离的设备/OAuth/原任务状态]
    AC --> SDK
    SC --- Journal
    AC --- Journal
  end
  Agent --> SS --> SC
  Agent --> AS --> AC
  SC -->|E01 /v1/service-executions及原单API| V4[V4 Backend]
  SDK -->|E02 Hub HTTP API| Hub[Hub Go API]
  SC -.官方办理URL.-> Browser[本人正常浏览器验证/付款]
  AC -.原消费授权/充值URL.-> Browser
  NoCLI[宿主无CLI：另按所需业务选我们托管的MCP，非当前CLI事务自动fallback]
```

[Backend client](../src/client/backend.ts)直调V4业务HTTP，[Hub client](../src/client/hub.ts)配置固定SDK，[api命令](../src/commands/api_commands.ts)保留hub兼容别名。设备/OAuth与原任务状态按端点隔离；一个安装包不意味着token可跨资源。

[三仓总图与V4详图](https://github.com/itpay-ai/compose-v4/blob/main/docs/ARCHITECTURE.md)；[Hub详图](https://github.com/itpay-ai/itpay-api-hub/blob/main/docs/ARCHITECTURE.md)。图为源码逻辑，CLI不调用MCP；包生成和发布是不同事实。


本仓是唯一CLI源码家。`src/main.ts`保留Services、订单、内容与账户命令；`src/commands/api_commands.ts`统一注册api及hub兼容别名；`src/client/hub.ts`是固定SDK的薄配置层。CLI API使用独立Hub合同/SDK调用Hub API，CLI Services直接调用V4 API，均不经MCP；不能为宿主复制业务状态机或直接解释供应商结果成付款/权限事实。

Services设备状态与Hub OAuth/Key、task ledger分别按当前端点保存。共同的ITPAY_STATE_DIR只提供受控存储位置，不把不同issuer/resource/token合并。真实Agent Type、Backend、Hub URL、launcher和状态目录在每个命令继承；setup参数不保证下个shell已继承。

生产入口更新（候选）：旧 launcher 及未显式选址的旧 Services 状态继续使用 `https://app.itpay.ai` 和原目录。新安装默认使用 `https://itpay.ai`。已声明宿主类型时复用按 origin 和宿主分隔的 canonical profile，独立的自定义状态根目录使用 `services-itpay.ai` 子目录。登录记录继续按 origin 分隔，Hub URL、issuer 与凭据沿用各自配置。

`skills/itpay`是Services入口；`skills/itpay-api`面向API任务。按需reference提供参数，Buyer JSON为正式运行输入，不能当旧报告清除。源码Seller能力不等于当前Buyer安装包开放sell；不在正常帮助引导未打包入口。

构建为Node18+ Buyer ESM，发布制品包括正式Skill/Buyer JSON/按命令参考和许可声明；Hub SDK从dependencies固定tgz打入bundle，没有可编辑vendor副本。机器声明在package/lock、SDK.source.json和release_identity.ts，文档不改这些版本。两份Skill和API参考页均入本地候选；API reader独立校验包内摘要/名称并忽略Services覆盖目录，不写身份或访问网络。未完成的自然体验见[待办](BACKLOG.md)。

删除前检查注册、CLI内部reader、随包文件清单、包测试和现有用户恢复状态；命令别名与字段不能仅靠文档消失。owner边界和变化规则见[合同](CONTRACTS.md)。


<a id="agent-connection-architecture"></a>
## Agent 连接与授权代次

未绑定买家的首连可携带显式 operation_id。连接确认页从 Hub 按已登录买家取得正式价格。无明确标识时仍先只读发现，未登录目录不披露受限商品。

```mermaid
flowchart LR
 P[每安装固定profile / 每进程同锁] --> O[Device / V4同一Buyer的逻辑connection]
 O --> A[原 verifier 对应的 AS done 302 / 网关落盘]
 O --> G[Hub独立receipt prepare / 预填单次额度]
 A --> J[Backend worker提交原receipt / 封旧执行代次]
 G --> J
 J --> C[激活当前代次 / consumer保持]
 C --> T[status ready / CLI兑换与新鲜me]
 C -.全入口验证后才可异步精确撤销.-> X[旧AS consent清理]
 T --> H[Hub资源及代次校验]
 H --> R[CLI普通读及call身份 / 3秒缓存]
 R --> S[show缓存原publication及展示价]
 S --> K[call原请求 / status --wait 120只读等待 / call --pending接续原intent]
 K --> F[Hub已核成功终态且held=0：保留原回执，释放任务活跃指针以办同委托下一查询]
 H --> W[Hub当次执行门禁 / grant余额预算 / 原单ACL]
 M[MCP独立OAuth] --> H
```

新普通Agent无默认周期限额，旧显式和APIKey预算保持；CLI/MCP独立授权。profile与可信连接分开；同页双owner同意、稳定consumer代次和原请求接续见[开发合同](DEVELOPMENT.md#agent-connection-target)。CLI loopback删除，MCP HTTPS callback/PKCE及Services链保持。

## N6.3 第二批：一次同意、按需凭据（开发服已实现）

```mermaid
flowchart TD
 T[CLI保存原任务与宿主独立profile] --> K[本地原Ed25519公钥 / 不调用Services]
 K --> D[全新 API 安装只读发现与展示真实报价]
 D --> C[V4 Agent连接：账号+本Agent公钥+原消费规则]
 K -->|Services 或原连接| C
 C --> P[一个官方同意页 / 人确认一次]
 P --> S[持久化本人同意 / 活跃与撤销门禁]
 S --> API[需要API：同一连接证明启动原Device OAuth]
 API --> AS[原Hydra登录/同意协议 / 消费已有明确同意，不再请人点]
 AS --> H[原Hub批准回执 / 预算 / 原consumer和代次]
 H --> HT[换取Hub OAuth / 新鲜me核验 / 原请求先status]
 S --> SV[需要Services：原设备登记和会话 / 同一公钥证明]
 SV --> SB[绑定并核对同一 buyer 与 connection / 原签名及原单ACL]
 SB --> SA[读取已绑定账号状态并显示脱敏账号 / CLI 已连接]
 X[本人撤销Agent连接] --> S
 X -->|立即拒绝已关联凭据| HT
 X -->|立即拒绝已关联凭据| SB
 API -.不调用Services / 不等Services健康.-> HT
```

开发服新安装使用 V4 持久同意记录，旧独立连接保留原路径。这，不是新身份或令牌系统：账号仍由V4登录，Hub令牌仍由Hydra签发、预算仍归Hub，Services仍用原设备签名和会话。未请求的业务不登记设备、不换取其凭据；旧profile/已受理或unknown任务不迁移。普通新连接的默认单次和旧显式预算沿原规则，不隐式付款。共享同意不共享token/resource/grant，也不把Services失败放进API就绪条件。

### API Key 与 OAuth 的显式选择

API 环境 Key 或安全 stdin 导入的 Key 可直接使用同一 API SDK；按需 API 入口先核所选 Key，不发起 OAuth。显式 Key 不被安装 profile 清除；私有存储保留 OAuth 与 Key，最后一次明确导入/连接选择凭据。原任务按原凭据隔离，切换凭据不能接管原单。Services 身份保持独立。


## 本人钱包充值接线

明确金额 → 原凭据本地保存 funding key → Hub 同账号同金额未付卡 → 官方 HTML/PNG 和同单收银台 → 本人付款 → 只读原 topup → 客户端自己持有的原 call --pending。普通钱包查询只给入口，不隐式建单；消费 grant 继续独立控制收费调用。


## Account connection update (2026-11-09, implementation)

```mermaid
flowchart LR
 CLI[New CLI connection] --> C[V4 consent enabled_surfaces]
 C --> S[Services original device proof]
 C --> H[Hub original Device exchange]
 V[V4 own-account read-only summary] --> M[Hub me / MCP account / CLI account]
 V --> B[Browser account]
 O[Signed original Collection Buyer] --> P[Credited account on payment card]
```

One enabled_surfaces field records consent; spending caps and accepted tasks retain their original identity. Credentials are issued on demand. V4 owns the account summary; authenticated Hub OAuth and api_hub Keys read the same masked own-account fields. No new profile scope or public ID. Human account references use the canonical Buyer final six characters everywhere. Wallet links name the current connection; browser wallets name the browser account; signed cards name the frozen credited account. Original-object account mismatches stop before the generic wallet and preserve the local return path. Implementation is not deployment or natural-host acceptance evidence.


## Connection review correction (2026-11-09)

```mermaid
flowchart LR
 A[Original identity and task] --> B[Validated scoped connection]
 B --> C[Explicit consent / safe read]
```

CLI profile continuation --> same absolute profile; Services Backend --> backend-qualified consent metadata --> original shared device key. Explicit re-consent stays on the original connection and task. Existing root metadata is only reused for its recorded Backend.

本批宿主入口：Muse已有正式install/setup/agent与默认plain-chat支持；新增grok、grok-bot保持各自真实类型和独立状态，显式声明，不猜测环境变量。仅源码能力，未发布npm；MCP连接与CLI身份继续独立。

### Original-wallet refund intent (candidate)

`api wallet` remains the only wallet command. Read a server preview first; an explicit `--refund-latest --refund-request <saved-id> --confirm` expresses full-original intent without amount/destination fields. Save its ID in the existing origin/credential task namespace before POST. Repeating that ID, including after timeout/restart or a newer credit, only GETs its original binding. A distinct explicit new ID may select the new latest original. `--refund-status <saved-id>` never writes. Normal verified OAuth only; Keys do not fall back. The fixed Hub SDK owns the shared contract, and the server owns original selection, eligibility, frozen amount/destination, automatic/manual decisions and actual settlement.

The saved draft includes the exact server-preview topup_id. Latest confirmation sends that original ID as a server-enforced precondition under the account lock, without money/destination. A newer credit before first acceptance returns refund_preview_changed with zero refund/hold; this requires a fresh preview and new explicit user consent. Accepted old IDs still recover their original. A draft missing its preview cannot confirm.
