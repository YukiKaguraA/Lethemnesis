# 漓铭可移植档案 v0.1.5 · 独立阅读与恢复说明

这份说明、[合成样本目录](sample-v0.1.5/)（含 [manifest.json](sample-v0.1.5/manifest.json) 与 [payload.json](sample-v0.1.5/payload.json)）以及[零依赖只读校验器](read-v0.1.5.mjs)可以脱离漓铭（Lethemnesis）代码库单独归档保存。校验器仅使用 Node.js 26 标准库（`node:fs`、`node:path`、`node:crypto`、`node:util`），不依赖数据库驱动、MCP SDK、模式校验第三方包、运行期注册表或网络。

即便三年后原客户端、宿主配置与内存索引均已不存在，阅读者仍可仅凭本文与 `read-v0.1.5.mjs` 独立核验一份 `schema_version="0.1.5"` 导出包（以及通过标准输入兼容核验旧版 `"0.1"` 单文件包），完整还原现行正式结论、试行工作方案、主人纠错链、置顶轨迹与已撤回历史。

---

## 先试着读一份

在 `portable` 目录下使用 Node.js 26（PowerShell 或任意终端）执行。以下示例开启 Node.js `--permission` 只读沙箱，仅授予读档程序与样本目录的读取权限：

```powershell
# 1. 目录模式：同时核验目录唯一成员、manifest.json 摘要、payload.json 原始字节数与 SHA-256、逐分区状态计数与引用完整性
node --permission --allow-fs-read=. ./read-v0.1.5.mjs --dir ./sample-v0.1.5 --sha256 ceb2b686c448760152161cdd90533be47c5feda74bdea7c6b0f79df76ae8cf37

# 2. 指定评估时钟（--now）：不改写磁盘原件，按给定 UTC 时刻重算含截止期的工作方案派生状态（R2@1 转为 expired）
node --permission --allow-fs-read=. ./read-v0.1.5.mjs --dir ./sample-v0.1.5 --now 2028-01-01T00:00:00Z

# 3. 精确版本回查（--record <空间> <分区标识或-> <记录ID> <版本>）：还原误驳重开、置顶与撤回全链路
node --permission --allow-fs-read=. ./read-v0.1.5.mjs --dir ./sample-v0.1.5 --record project lake-42 R3 1

# 4. 标准输入模式（兼容单文件 payload.json 与旧版 0.1 导出包）：保留原始字节做 SHA-256 核对
node -e "const fs=require('node:fs'), cp=require('node:child_process'), p=require('node:path').resolve('read-v0.1.5.mjs'), f=require('node:path').resolve('sample-v0.1.5/payload.json'); const r=cp.spawnSync(process.execPath,['--permission','--allow-fs-read='+p,p,'--sha256','7014d403f5f3113ddb19ee43f4600f531bde1a0a3a40c9e42a9c182fd9db830f'],{stdio:[fs.openSync(f,'r'),'inherit','inherit']}); process.exitCode=r.status??2"
```

- **默认输出（不带 `--record`）**：仅输出各分区的版本计数、现行与历史记录引用（`ID@rev`）、活跃工作方案的读时派生状态、当前置顶引用、各状态提议编号及两本回执数量，**不输出任何正文或依据文本**，防止离线巡检时在终端日志中意外铺开敏感正文。
- **精确回查（`--record <space> <owner_or_dash> <id> <rev>`）**：`global` 分区标识填 `-`，`project` 填 `project_id`，`personal` 填 `owner_actor_id`。返回该精确版本全文、工作方案依赖状态（`based_on_status`）、原批准提议及重开/更正溯源链（`review_lineage`）、撤回提议、Agent 操作回执、关联主人审计回执（`owner_receipts`）与置顶历史事件。
- **失败契约**：凡遇未知版本、UTF-8 编码非法、含 BOM、JSON 原始字节存在重复对象键（含 `\uXXXX` 转义重复键）、原型污染键、额外目录文件、摘要或字节数不符、计数失配、断链、工作方案同键分叉、伪造主人回执、纠错回环、非法置顶或私有路径泄露，一律向 `stderr` 输出简短拒绝码（`archive refused (<code>)`），**保持 `stdout` 完全为空**，并以退出码 `2` 终止。

> **安全边界**：本工具仅供档案持有者离线核验与恢复预检。持有导出包的人可读出其中的历史与撤回记录；切勿将本程序直接挂接为未鉴权的 Agent 查询接口，切勿自动访问包内任何外部文本标识，也不要把未经重绑鉴权的输出暴露给跨角色会话。清单中的 `sha256` 需与可信外部记录对照才能证明传输未遭篡改。

---

## 1　双文件档案结构（`manifest.json` + `payload.json`）

`v0.1.5` 可移植档案由同一目录下的两个严格 UTF-8（无 BOM、对象键唯一）JSON 文件组成，目录内禁止出现任何额外文件、子目录或符号链接。

### 1.1　清单文件 `manifest.json`

| 字段 | 含义与校验规则 |
|---|---|
| `schema_version` | 固定为 `"0.1.5"`。未知版本必须直接拒绝 |
| `generator` | `{ name, version }`，记录生成该导出包的工具名称与版本，不含本机路径或凭据 |
| `exported_at` | 真实有效的 UTC 时间（`YYYY-MM-DDTHH:mm:ss(.sss)Z`），须与 `payload.exported_at` 完全一致 |
| `scopes` | `{ global: boolean, project_ids: string[], personal_actor_ids: string[] }`。至少选中一项；ID 列表去重且不得仅靠大小写区分；须与 `payload.scopes` 完全一致 |
| `member` | `{ path: "payload.json", bytes: integer >= 1, sha256: hex64 }`。`path` 固定为相对名 `"payload.json"`（禁止路径跳转），`bytes` 与 `sha256` 必须精确匹配 `payload.json` 的原始字节长度与 SHA-256 |
| `partitions[]` | 非空分区摘要数组，键集合必须与 `scopes` 选中的分区一一对应。每项含 `partition_key`、`partition_rev`、`record_versions`、`record_statuses`（`normal/confirmed/superseded/withdrawn`）、`proposal_statuses`（`pending/approved/rejected`）、`operations`、`owner_actions`、`pin_events`，所有计数必须与 `payload.json` 对应分区逐项相等 |
| `missing` | 未随包收录的外部原始附件或未纳入材料的非敏感说明列表（不得枚举未授权的隐藏分区） |
| `excluded` | 明确按规范剔除的运行态项，如 `["local_mappings", "live_urls", "caches"]` |
| `requires_rebinding` | 布尔值。宿主本地工作区路径、个人会话身份与访问令牌从不随包迁移，恢复到新环境后需显式重绑 |

### 1.2　载荷文件 `payload.json`

顶层包含 `schema_version:"0.1.5"`、`exported_at`、`scopes`、`projects[]`（仅含 `project_id` 与可选 `display_name`，不含本地磁盘路径）及 `partitions:{ global?, projects, personal }`。

每个 `0.1.5` 分区状态包含：
- **基础标识与序号**：`schema_version:"0.1.5"`、`space`、`project_id?`（仅项目分区）、`owner_actor_id?`（仅个人分区）、单调递增的正整数分区修订号 `partition_rev`、以及正整数分配游标 `next_record_seq`、`next_proposal_seq`。分配游标只记录历史分配进度，不等于当前存活记录数。
- **核心实体表**：`records[]`、`proposals[]`、`operations{}`（Agent 写操作幂等回执表）、`owner_actions{}`（主人本机网页审核与纠错幂等回执表）。
- **项目置顶状态**（**仅 `space:"project"` 存在**，`global` 与 `personal` 严禁携带）：`pinned`（`null` 或 `{ id, rev, ... }`）与 `pin_history[]`。

个人分区（`personal`）中的所有记录、提议、贡献者与 Agent 操作回执的 `actor_id` 必须严格等于该分区的 `owner_actor_id`，且 `scope_upgraded` 不得为 `true`。任何公共或项目内容中均不得残留私有定位符、本机绝对路径、回环审核链接（`review_url`）或内联密钥。

---

## 2　记录、版本链与工作方案（`working_plan`）

### 2.1　普通与正式记录

- **标识与连续链**：记录完整键为 `(partition, id, rev)`。ID 原样保存（如 `D1`、`R3`），绝不用序号反推。同一 `id` 在分区内的版本必须构成 `1..k` 连续整数链：`1..k-1` 版状态必为 `superseded` 且具双向对称的 `superseded_by` ↔ `replaces` 引用；末版 `k` 为 `normal`、`confirmed` 或 `withdrawn`。撤回（`withdrawn`）使该链停用，**绝不让旧版 `superseded` 自动复活**。
- **种类与阶段**：`kind` 在 `0.1` 原九类（`progress/observation/hypothesis/experience/episode/decision/preference/deployment/acceptance`）之上新增项目专属的 `working_plan`；`stage` 取 `general/planned/implemented/tested/deployed/accepted`。`episode` 仅限 `personal` 空间；显式阻塞标记 `conditions.blocked`（布尔值）在 `0.1.5` 中仅允许出现在项目 `progress` 记录上。
- **正式结论唯一键（`conclusion_key`）**：`global` 空间全部记录，或 `decision`、`preference`、`deployment`（及 `stage:"deployed"`）、`acceptance`（及 `stage:"accepted"`）均属正式类别，按规范化 JSON 生成 `conclusion_key`。同一分区内同一 `conclusion_key` 在任意时刻至多只能有一条 `status:"confirmed"` 的有效记录。
- **根证据与贡献轨迹**：`contributors[0]` 固定对应初始作者与原始依据；合并补充证据不虚增独立根来源。早期离线导入的种子记录允许以 `operation_id:"seed:<id>@<rev>"` 标识且无对应提交提议，按原样保留其真实缺口。

### 2.2　工作方案（`kind:"working_plan"`）的单链与读时状态推导

`working_plan` 用于多端主会话在不触碰正式结论的前提下接力推进试行方案：
1. **作用域与持久化状态**：仅限 `space:"project"` 且 `stage:"general"`。不进入审批箱（无 `proposals` 项）、不进入 `brief`、不可置顶、无 `conclusion_key`、不可走 `withdraw`。持久化 `status` 仅取 `normal`（链末版）或 `superseded`（历史版），跨版本允许不同授权成员续写，每次续写均有独立的 Agent `operations` 回执。
2. **一键一链不变量**：方案键由规范化的 `{ space:"project", project_id, topic: trim(topic), conditions: normalizeConditions(conditions) }` 唯一决定（`conditions` 必填且禁止含 `blocked`）。同一项目分区内，**绝不允许两个不同记录 ID 共享同一规范化方案键**，同一 ID 跨版本也不得篡改方案键或切换 `kind`。
3. **正式依据引用（`based_on`）与历史合法性**：`based_on` 为 `0..8` 个同项目不重复的 `{ id, rev }` 正式非偏好记录引用（独立试验可为 `[]`）。**归档与恢复铁律**：方案写入时引用的有效决定（如 `D1@1`）后来被新决定（`D1@2`）替代或被主人撤回，**绝不使该历史方案变成“损坏记录”**；导入与读档必须保留原引用，并在读取时刻按以下严格顺序推导 `plan_state`：
   1. `status === "superseded"`（非末版） → `superseded`
   2. `plan_closed === true`（或 `plan_action === "conclude"`，已显式结案，不带 `valid_until`） → `concluded`
   3. 评估时刻 `evalNow >= valid_until`（已达或越过 UTC 截止时刻） → `expired`
   4. `based_on` 中任一目标不再处于 `status === "confirmed"`（已 `superseded`、`withdrawn` 或当前不可核实） → `needs_recheck`（在 `based_on_status` 中逐项标明目标现态及可用的 `latest_confirmed_rev`）
   5. 其余情形 → `current`（当前维护人 `current_maintainer` 取链末版 `actor_id`）

---

## 3　两本回执账本与提议溯源（`origin`）

`v0.1.5` 将 **Agent 提交回执** 与 **主人本机网页动作回执** 彻底分离，确保主人重开、更正或撤回时绝不为原作者伪造虚假的 Agent 提交记录：

| 账本 / 字段 | 键格式与校验契约 |
|---|---|
| `operations` | 键为紧凑 JSON `["<actor_id>","<host>","<instance>","<operation_id>"]`。仅记录 Agent 真实发起的首次提交结果（`recorded / pending / duplicate`）与初始规范载荷 SHA-256（`payload_hash`）。后续审批裁决绝不篡改原 `pending` 回执 |
| `owner_actions` | 键为紧凑 JSON `["<reviewer>","<owner_operation_id>"]`。每条含唯一的 `owner_action_id`（如 `W1`）、`reviewer`、`owner_operation_id`、`action`（`reopen/correct/withdraw/pin/unpin/approve/reject/defer/batch`）、UTC 时间戳、包含 `expected_partition_rev` 在内的原始规范请求摘要（`payload_hash`）、`committed_partition_rev`（`<= partition_rev`）与首次执行结果 |

> **未发布开发样本兼容边界**：`0.1` 正式导出包不含 `owner_actions`，升级路径不受影响。早期 `v0.1.5` 开发快照（`dev@65d82cc` 及之前，尚未将 `expected_partition_rev` 计入 `owner_actions[*].payload_hash`）生成的未发布开发包仍可通过预检与恢复，但原样重放其中旧开发回执的 `owner_operation_id` 会因摘要算法差异返回 `operation_payload_mismatch`（不改写分区状态）。未发布的开发样本应基于 PR #4 之后的提交重新生成；参见 `docs/decisions/0002-owner-action-precondition-hash.md`。

每条 `0.1.5` 提议（`proposals[]`）均显式标明 `origin`：
- **`agent_propose`**：由 Agent 提交。必带 `operation_id`，并在 `operations` 中存在指向该提议 `candidate_rev: 1` 的 `pending` 回执；不带任何 `owner_*` 发起字段。
- **`owner_reopen`**：主人对误驳提议发起重开。**严禁携带 `operation_id`**；必带 `owner_action_id`、`owner_initiated_by`（对应 `owner_actions` 中 `action:"reopen"` 回执）及 `reopened_from:{ proposal_id, candidate_rev }`。原提议保持 `status:"rejected"` 不改写，新提议完整保留原作者 `actor_id`、`contributors` 与 `change`。同一被驳回提议至多只能有一个重开后继，且 `reopened_from` 链严禁成环。
- **`owner_correct`**：主人对已确认记录发起受控更正候选。**严禁携带 `operation_id`**；必带 `owner_action_id`、`owner_initiated_by`（对应 `action:"correct"` 回执）、`corrected_from:{ id, rev, proposal_id? }` 与 `owner_edit: true`（及可选 `owner_patch:{ text, basis, root_source_ids }`）。更正只能修订正文并补充依据与根来源，**严禁篡改原记录的 `topic`、规范化 `conditions`、`kind`、`stage`、`conclusion_category` 与原作者 `actor_id` / `contributors[0]`**；获批产生的新记录同样标记 `owner_edit: true`，不把主人改写的话归给原作者。`corrected_from` 链严禁成环。
- **`owner_withdraw`**：主人确认影响预览后一次原子撤回（方案 A）。**严禁携带 `operation_id`**；状态直接为 `status:"approved"`，`change.action:"withdraw"`，对应 `owner_actions` 中 `action:"withdraw"` 回执，目标记录同步置 `status:"withdrawn"` 且 `withdrawal_proposal_id` 反指该提议。

---

## 4　项目置顶（`pinned`）与置顶审计（`pin_history`）

- 每个 `project` 分区至多拥有一个置顶位 `pinned`（空位为 `null`）。
- 若 `pinned !== null`，其 `{ id, rev }` 必须指向本分区内**当前 `status === "confirmed"` 且 `kind` 既非 `"preference"` 也非 `"working_plan"`** 的正式记录。
- `pin_history[]` 按顺序记录每次手动或联动变更，动作取 `pin`、`unpin`、`auto_unpin_on_supersede`（目标被新版替代时同一事务内自动清零，新版不自动继承）、`auto_unpin_on_withdraw`（目标被撤回时同一事务内自动清零）。每条事件均须绑定合法存在的目标 `{ id, rev }` 与 `owner_action_id`。当末尾事件为取消或自动失效时，`pinned` 必为 `null`。

---

## 5　样本 `sample-v0.1.5`（项目 `lake-42`）速览

- `manifest.json`（`1032` 字节，SHA-256 `ceb2b686c448760152161cdd90533be47c5feda74bdea7c6b0f79df76ae8cf37`）
- `payload.json`（`40190` 字节，SHA-256 `7014d403f5f3113ddb19ee43f4600f531bde1a0a3a40c9e42a9c182fd9db830f`）
- 分区 `project:lake-42`（`partition_rev: 16`，9 个记录版本、6 条提议、7 份 Agent 回执、8 份主人动作回执、2 条置顶事件）：
  - **正式决定演进**：种子决定 `D1@1`（`superseded`）经 Agent 提议 `P5`（主人动作 `W0` 批准）升级为现行 `D1@2`（`confirmed`）。
  - **工作方案三态与跨端续写**：`R1@1` 依赖旧版 `D1@1`，读时自动推导为 `needs_recheck`（并提示最新确认版 `D1@2`）；`R2@1` 依赖 `D1@2` 且未过截止期 `2027-06-01T00:00:00Z`，推导为 `current`；`R4@1`（`fixture-a` 创建）由 `fixture-b` 跨端续写为 `R4@2`（`plan_action:"conclude", plan_closed:true`），推导为 `concluded`。
  - **误驳重开 → 置顶 → 原子撤回联动**：Agent 提议 `P1` 被误驳（`W0R`，保持 `rejected`）→ 主人通过 `W1` 重开为 `P2`（`origin:"owner_reopen"`）并经 `W2` 批准生成 `R3@1` → 经 `W3` 置顶 → 经 `W4` 原子撤回生成 `P3`（`origin:"owner_withdraw"`），`R3@1` 变为 `withdrawn`，`pinned` 清为 `null`，`pin_history` 完整记录 `pin (W3)` 与 `auto_unpin_on_withdraw (W4)`。
  - **主人受控更正（`owner_correct`）**：主人针对种子决定 `D2@1` 通过 `W5` 创建更正候选 `P4`（`owner_edit:true`）并经 `W6` 批准为现行 `D2@2`，保留 `fixture-a` 原始贡献记录的同时显式分离 `owner_patch`。
  - **待审队列**：`P6`（`origin:"agent_propose"`）保持 `pending`。

---

## 6　独立恢复的最低安全次序

1. **原件保全与字节预检**：核对目录仅含 `manifest.json` 与 `payload.json`（无符号链接、无多余文件），用致命模式校验无 BOM 的 UTF-8 编码，扫描原始 JSON 词法流排除任何重复对象键与危险原型键，再核对外部可信摘要及 `manifest.member` 的 `bytes` 与 `sha256`。
2. **全图结构与双账本核验**：核对 `manifest` 与 `payload` 的 `scopes`、`exported_at` 及逐分区状态计数；重建记录版本链、正式结论唯一键、工作方案单链键、两本回执（`operations` 与 `owner_actions`）、重开/更正无环溯源链及置顶历史状态机。任何一项违背即中止，不产出半成品。
3. **空目录隔离写入**：严禁在运行中的原数据目录原地覆盖或降级。目标恢复目录必须为空目录，先以排他方式创建并同步 `.restore-in-progress` 隔离标记；全部分区文件与空注册表通过原子写加回读校验落盘后，最后一步才移除隔离标记。中途失败必须保留该标记，阻止守护进程挂载残缺目录。
4. **显式重绑与读时重算**：在新环境中重新登记项目本地路径并由可信宿主绑定个人会话身份，从持久事实重建内存索引，按当前读时钟动态推导 `working_plan` 的 `plan_state`。恢复完成且核对无误前，不得将个人分区或历史撤回内容暴露给会话接口。
