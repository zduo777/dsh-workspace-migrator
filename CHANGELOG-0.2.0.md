# 0.2.0（2026-12-30）

兼容官方 DeepSeek Harness `0.4.0-rc.2` 的 workspace registry v3，同时保留 DSH Desktop `0.2.3-alpha.4` 的 v2。

## 改动

- 工作区注册表支持 v2 与 v3。v3 的工作区路径由
  `defaultEnvironmentId` 指向的 `tables.environments` 首个目录 resource 解析；
  写回时只修改该 resource，保留 v3 文档结构、environment id 和其余字段。
- v3 校验新增 environments 结构、defaultEnvironmentId 唯一性、主目录 resource 类型检查。
- `engines.dsh` 改为 `^0.2.3-alpha.4 || ^0.4.0-rc.2`，版本升至 0.2.0。
- README 补充官方客户端兼容说明。

## 验证

- `npm test`：10 passed / 0 failed；新增 v3 fixture 覆盖 plan、apply、verify、rollback。
- 官方客户端 `0.4.0-rc.2` 隔离 home 从本地目录安装 0.2.0 成功；插件状态页/sidebar 正常，
  `/state` 返回 9 个工作区及其路径，`/verify` 通过，`/plan` 为 ai-video-tag 生成无阻塞计划。
- 未在真实 DSH Desktop 数据上执行 apply；v2 兼容路径由原有全部测试覆盖。
