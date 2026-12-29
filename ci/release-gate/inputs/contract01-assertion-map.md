# KPY-RELEASE-CI-CONTRACT-01 新旧断言映射

本文件只描述版本化测试契约，不修改 `src/`、Prisma schema、15 份迁移或历史数据。

| 契约 | 历史入口 | CONTRACT-01 入口 | 验证方式 | 本轮结果 |
| --- | --- | --- | --- | --- |
| P0 公共列表 REAL+PUBLIC、显式 DTO、`private,no-store` | `scripts/test-p0-rfq-public-access.ts` 源码正则 | `contract01-rfq.test.cjs` / `CONTRACT-01 P0` | 实际调用 GET route，检查 Prisma where/select、响应键白名单、脱敏与缓存头 | PASS |
| 旧创建 POST 停用且零 DB | 同上，旧断言含 `Cache-Control: no-store` | `CONTRACT-01 P0` | Proxy Prisma 证明零访问并断言 410 | PASS（410/零 DB）；旧 `no-store` 响应头在冻结 `src/app/api/rfq/route.ts` 中不存在，本轮未改业务源码，记为遗留响应头差异，不冒充已恢复 |
| 七种可见性、联系人/报价附件遮蔽 | 旧测试正则 + `canSupplierAccessRfq` | `CONTRACT-01 P0 visibility/detail/contact invariants` | 调用真实权限/DTO 纯函数；P2-1D 兼容套件继续覆盖服务端页面链 | PASS |
| P0-05 distinct supplier 计数 | 旧 TAP `P0-05` | `CONTRACT-01 P0-05` | 断言 Prisma `quotes.distinct=['supplierId']`、REAL 过滤、搜索/状态/排序/分页参数，并以数据库 distinct 后夹具验证计数 | PASS |
| P2-12 错绑、并发认领、故障回滚、旧数据不变 | `rfq-supplier.test.cjs` P2-12 | `CONTRACT-01 P2-12 rollback` | 内存事务夹具执行错误文件、丢失 claim、写明细故障 | PASS |
| P2-12 已确认普通批次重复确认 | 旧断言期望 400 | `CONTRACT-01 P2-12 stale` | 首次 confirm 成功后用同批次再次 confirm，断言 409 `QUOTE_BATCH_STALE`，且无 create/line/claim 与状态变化 | PASS |
| GAP-03 撤回报价不可覆盖（普通/Excel） | 旧 TAP 要求到达 `tx.existing` 且匹配旧异常文案 | `CONTRACT-01 GAP-03 OFF` | 按当前实现验证前置安全拒绝：普通入口 `QUOTE_WITHDRAWN`；Excel preview 同码且不创建批次；V1/明细/附件不变 | PASS |
| GAP-03 OFF 禁止重报 | 旧生命周期无显式版本化开关矩阵 | `CONTRACT-01 GAP-03 OFF RESUBMIT` | 关闭开关时显式 RESUBMIT 返回 `QUOTE_RESUBMIT_DISABLED`，零写入 | PASS |
| GAP-03/P2-12 ON 合法 V2 与同键幂等重放 | 旧套件未覆盖 C4 后 V2 写入链 | `CONTRACT-01 RESUBMIT-ON` 子进程 | 版本化内存 V2 夹具验证 V1 原样、V2 `previousQuoteId/versionNo`、同 request key 重放返回同 ID 且无重复明细；冲突键返回 `QUOTE_REQUEST_REPLAY_CONFLICT` | PASS（测试夹具级；非真实 PG 并发证明） |
| D-06 统一 `--require`/runner | FIX-02 Python 与 YAML 分别拼接旧 TAP 入口 | `scripts/ci/run-contract01.cjs` | YAML 与 `release_gate_v1.py` 均调用同一 Node runner；runner 内部固定 CONTRACT-01 hook 相对路径 | PASS（静态/内存） |
| P2-1D 历史兼容 | `scripts/ci/p2-1d-compat.ts` | 统一 runner 第一阶段 | 原兼容 runner 未改断言 | 187 checks PASS |

## 未扩大的范围

- 不重跑或替代 C4 业务独立验收、邮箱身份独立验收；既有证据由原交付目录保留。
- 不把内存夹具结果表述为真实 PostgreSQL 并发、浏览器端到端或 WorkBuddy 独立复验。
- 不修改 15 份迁移、guarded supplement、历史 TAP/P0 原件及 FIX-02 失败日志。
- 正式 Git CI 仍需负责人批准提交、完整 Git 对象和外置批准信封；本轮无 Git 写入，不能宣称正式 Git CI PASS。
