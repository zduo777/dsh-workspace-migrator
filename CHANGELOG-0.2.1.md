# 0.2.1（2026-12-30）

修复官方客户端里仍把旧 DSH Desktop 数据目录当作当前 home 的问题。

## 改动

- 插件实例优先使用运行中 profile 的 `profileContext.home`，其次才读
  `DSH_HOME` 和平台探测；官方客户端不再误读
  `~/Library/Application Support/dsh-desktop/harness`。
- 离线 CLI 不受影响，仍可用 `--home` 或 `DSH_HOME` 指定目标。

## 验证

- `npm test`：11 passed / 0 failed，新增 profile home 优先级测试。
