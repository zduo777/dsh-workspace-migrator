# dsh-workspace-migrator

DSH 工作区路径迁移插件。把工作区从一个目录迁到另一个目录，同时保留：

- 会话日志和全部历史事件；
- 投影缓存中的标题、统计等派生数据；
- 工作区身份、标题、顺序、会话成员顺序、归档与置顶集合；
- 隐藏子代理和其他未挂接会话；
- 会话之间的 `parentSession` 父子关系；
- 附件对象库。

兼容 DSH Desktop `0.2.3-alpha.4`（workspace registry v2）和官方 DeepSeek Harness `0.4.0-rc.2`（workspace registry v3；v3 的工作区路径从 `defaultEnvironmentId` 指向的 environment 读取）。

插件页的 home 优先取运行中 profile 的 `profileContext.home`；`DSH_HOME` 和平台路径只作为离线 CLI 或旧宿主的兜底。

插件在 DSH 内**只读预检并生成计划**。真正修改 DSH 数据必须由随包 CLI 在 DSH 完全退出后执行，因为工作区注册表和不可变的 session header 都没有运行中的路径修改 API，热改会和内存状态、写队列冲突。

## 安装

本目录是一个独立的 DSH bundle。通过 DSH 的 **Plugins → Add plugin** 选择本目录安装即可；不要手工改写 profile 的 `package.json` 或 `cordis.patch.yml`。安装后插件出现在侧栏「工作区迁移」。

## 使用

1. 在 DSH 侧栏打开「工作区迁移」。
2. 选择源工作区，填写一个**已存在的绝对路径**作为目标目录。目标目录不能已是另一个工作区；当前版本不合并工作区。
3. 点击「生成预检」。有阻塞项时先处理；通过后复制页面给出的命令。
4. **完全退出 DSH**（只关窗口不算）。
5. 在终端运行复制的命令：

   ```sh
   ELECTRON_RUN_AS_NODE=1 "/Applications/DSH Desktop.app/Contents/Frameworks/DSH Desktop Helper.app/Contents/MacOS/DSH Desktop Helper" \
     "/path/to/plugin/dsh/cli.js" apply --plan "/path/to/plan.json" --yes-i-quit-dsh
   ```

   DSH 在页面里会给出本机实际路径；也可以使用系统上的 Node 24 直接运行 `node <plugin>/dsh/cli.js apply ...`。
6. 重新启动 DSH，回到「工作区迁移」点击「核对当前数据」。确认后再决定是否保留备份。

CLI 会拒绝执行仍在运行的 DSH Desktop（读取 profile 的 `.desktop-profile-use.lock` 中的 pid）。该检查不能覆盖不经 Desktop 启动的进程，因此仍要求 `--yes-i-quit-dsh` 显式确认。

如果源工作区里还有正在运行的会话，退出 DSH 时可能追加事件而使页面生成的计划过期。此时可在完全退出 DSH 后，用 `node dsh/cli.js plan ...` 重新生成计划，再执行 apply。

## 迁移规则

- **工作区**：只把工作区主目录换成目标目录。workspace registry v2 改 `path`，v3 改 `defaultEnvironmentId` 指向的 environment 的首个目录 resource。workspace ID、标题、`workspaceIds` 顺序、`sessionIds` 内容与顺序、归档/置顶集合、默认工作区 ID 均不改。
- **会话范围**：该工作区的登记成员，加上所有 `header.cwd` 指向旧工作区的会话（包括未挂接会话、隐藏子代理）。不会因此新增或删除工作区成员。只注册了成员关系但没有日志的会话壳也会随目录移动。
- **会话日志**：只重写当前 v4 日志的第一个物理 header 帧里的 `cwd`。后续事件帧逐字节保留，不解码、不重新编码；session ID、`parentSession`、`origin`、`delegationDepth` 不变。
- **投影缓存**：会话 ID 对应文件不移动。更新 `record.identity.cwd`；只有当当前目录来自 header、且日志里没有把当前目录改回旧路径的真实 `workspace-root/change` 事件时，才把 `workingDirectory` 行同步到新路径。其他历史文字（标题、大纲、收件箱等）即使包含旧路径也不改。无法识别的缓存版本保持原样，由 DSH 重建。
- **附件**：`attachments/` 是全局内容寻址存储，完全不移动、不删除、不重写。迁移前后会核对文件数与字节数。
- **父子会话**：按 session ID 保持，不重新生成 ID，不重排、不重建成员关系。父子 cwd 不同时不强行一起移动。
- **项目目录**：插件只迁移 DSH 数据；不移动或删除仓库、项目目录、旧 DSH session bucket。

### 会阻止迁移的情况

- workspace 注册表版本不是 v2/v3、存在未完成的注册表 mutation 标记，或格式异常；
- 任一会话不是 session format v4，或单会话存在多个日志代际（当前版本保守拒绝）；
- 工作区注册成员存在，但它的 `header.cwd` 不指向源工作区；
- 全局存在重复 session ID；
- 目标目录不存在、等于源路径、或已经是另一个工作区；
- 会话目录内含符号链接/特殊文件，或目标会话目录已存在；
- 备份目录与 `sessions/` 不在同一文件系统，或可用空间不足；
- 生成计划后目标数据又发生了变化，或 apply 时 DSH 仍在运行。

### 警告

- 工作区成员在会话存储里不存在（会保留成员记录，但无法迁移不存在的日志）；
- 投影缓存版本、生命周期或 cwd 与 header 不一致（由 DSH 重建）；
- 会话含真实的 `workspace-root/change` 事件并指向旧路径：header/工作区迁移后，该会话的当前目录仍保留日志记录里的旧路径，缓存里的当前目录也不改；
- 存在无父会话的子代理、仅锁文件的会话壳等既有异常。

## 计划、事务与回滚

预检生成 `<dataDir>/plans/<plan-id>.json`，不修改用户数据。apply 会：

1. 重新读取 workspace 注册表、所有 session header 和选中会话目录指纹，拒绝过期计划；
2. 把 `workspace.json`、需要修改的投影缓存和完整原会话目录复制/移动到 `<backupDir>/<plan-id>/`；
3. 在临时目录构造完整的新会话目录，逐字节验证事件体哈希；
4. 把原会话目录移入备份，把新目录移入目标 bucket；
5. 原子替换 `workspace.json` 和各投影缓存；
6. 扫描确认 session ID 集合未变、成员关系未变、目标 header/cwd/日志哈希正确；
7. 写入 `committed` 结果。备份不会自动删除。

回滚：

```sh
node dsh/cli.js rollback --transaction <backupDir>/<plan-id> --yes-i-quit-dsh
```

回滚要求 DSH 已完全退出，并且迁移后的 workspace 注册表、已迁移会话日志、已更新投影缓存都没有在 apply 之后被 DSH 改写。如果已经用新路径开过会话并产生了新历史，回滚会拒绝而不是丢掉这些内容；请人工处理或从备份恢复。

确认无需回滚后，可以永久删除该事务备份：

```sh
node dsh/cli.js cleanup --transaction <backupDir>/<plan-id> --yes
```

## CLI 参考

```text
plan         --workspace <id> --to <absolute-dir> [--home <path>] [--data-dir <path>] [--backup-dir <path>]
apply        --plan <plan.json> --yes-i-quit-dsh
verify       [--home <path>] [--json]
rollback     --transaction <dir> --yes-i-quit-dsh
cleanup      --transaction <dir> --yes
transactions [--backup-dir <path>] [--home <path>]
```

`--home` 未指定时优先 `$DSH_HOME`，再识别 DSH Desktop 的 harness 目录，最后回退到 `~/.dsh`。`apply` 只读取计划文件；计划中包含所有路径、会话清单、哈希和预期结果。

## 限制

- 支持 DSH `0.2.3-alpha.4` 与官方 DeepSeek Harness `0.4.0-rc.2`：session format v4、workspace 域 v2/v3、projection cache 域 v7；DSH 升级后若格式变化会拒绝运行，应先更新解析和测试。
- 一次只迁移一个工作区；不支持合并两个工作区。
- 不迁移当前 v4 以外的历史格式代际；当前任务数据全部为 v4。
- 不移动或删除项目文件夹，也不清理已空的旧 session bucket。
- 不支持并发 apply：同一时间只允许一个未完成事务；已有事务未完成时先回滚或清理。
- 回滚依赖事务备份；执行 `cleanup` 后无法回滚。
- 可选的会话全文搜索索引是派生数据，不随本插件移动或删除；DSH 在后续观察来源变化时应自行对账。
