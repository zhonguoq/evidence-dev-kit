# Evidence-Driven Plugin Dev Kit (`evidence-dev-kit`)

> **面向 Google Antigravity (`agy`) 插件包（Plugin Bundle）研发的可复用「多 Agent 并行车道 + 强 GitHub 证据审查门禁 + 可切换零重启热重载引擎」套件。**  
> 零 `node_modules` 依赖、开箱即用，支持主 Agent 编排子 Agent/Swarm 与多终端并行 `agy`，让多任务隔离开发、安全护栏、按需试用预览与人工确认合入无缝协同。

- **GitHub 仓库**: `https://github.com/zhonguoq/evidence-dev-kit`
- **当前版本**: `v2.0.0`
- **运行要求**: Node.js `>= 20.0.0`、`git`（可选：`gh` CLI 用于 PR/Issue 联动、`agy` CLI 用于严格校验；目标仓库自备 `esbuild` 用于零重启热重载）
- **许可证**: MIT

---

## 1. 给 AI Agent 的 60 秒快速上手（Quickstart for AI Agents）

### 核心定位
- 这是一个 **插件研发工作区用的多 Agent Harness（脚手架与门禁套件）**，**不是**终端用户业务插件。
- 业务插件放在目标仓库的 `plugins/<plugin-name>/` 下，**严禁**放进开发仓库自己的 `.agents/plugins/`。
- **强 GitHub 需求与证据模型**：
  - 长期架构规格与不变量保存在仓库的 `docs/SPEC.md`；
  - 任务需求与可观测验收标准保存在 **GitHub Issue (`#N`)**；
  - 交付证据（`npm run verify` 回执、`@verifier` 审计结论、UI 截图、`Closes #N`）保存在 **GitHub PR**（不再在仓库中维护易冲突的 `docs/RTM.md` / `walkthrough.md`）。
- **1 任务/Issue = 1 独立 `git worktree` 车道 + 1 独立分支**，开发完成后提交 PR，由开发者审阅（并可零重启切换热重载试用车道效果）且**明确确认合入**后，再同步基线解冲突、复验并合入主干。

### 三种接入方式

#### 方式 1（推荐 · 新插件仓库作为 Git Submodule 引入）
```bash
git submodule add https://github.com/zhonguoq/evidence-dev-kit.git kits/evidence-dev-kit
node kits/evidence-dev-kit/scripts/bootstrap-dev-repo.mjs .
```

#### 方式 2（一键拷贝脚手架，无需 Submodule）
```bash
git clone --depth 1 https://github.com/zhonguoq/evidence-dev-kit.git /tmp/edk
node /tmp/edk/scripts/bootstrap-dev-repo.mjs /path/to/your-plugin-repo
rm -rf /tmp/edk
```
`bootstrap-dev-repo.mjs` 会自动：
1. 将干净的套件文件拷贝到 `<target>/kits/evidence-dev-kit/`（排除 `.git`、`.github`、`tests`、`package.json` 等研发元数据）。
2. 生成 `<target>/.agents/plugins.json`（仅启用 `evidence-dev-kit`）。
3. 生成默认 `<target>/dev-hot-reload.json`、`docs/SPEC.md`、`.github/ISSUE_TEMPLATE/requirement.yml` 与 `.github/PULL_REQUEST_TEMPLATE.md`（已存在则不覆盖）。

#### 方式 3（直接通过 GitHub 全局安装为 `agy` 插件）
```bash
agy plugin validate https://github.com/zhonguoq/evidence-dev-kit --strict
agy plugin install https://github.com/zhonguoq/evidence-dev-kit
```

---

## 2. 多 Agent 并行车道与人工确认合入流程

```bash
# 1. 检查拟分配的文件所有权是否存在重叠
node kits/evidence-dev-kit/scripts/lane-manager.mjs check-overlap --own "src/auth/**,tests/auth/**"

# 2. 为每个 GitHub Issue 创建独立 worktree 车道与分支
node kits/evidence-dev-kit/scripts/lane-manager.mjs create \
  --lane issue-41-auth --issue 41 --own "src/auth/**,tests/auth/**" --link-node-modules
node kits/evidence-dev-kit/scripts/lane-manager.mjs create \
  --lane issue-42-search --issue 42 --own "src/search/**,tests/search/**" --link-node-modules

# 3. 在各自车道完成开发后运行验证并记录 HEAD SHA 验证回执（兼容超 10 秒后台异步任务）
node kits/evidence-dev-kit/scripts/lane-manager.mjs verify --lane issue-41-auth

# 4. 查看所有活跃车道、验证回执与当前热重载生效目标
node kits/evidence-dev-kit/scripts/lane-manager.mjs list

# 5. 通过 @verifier 独立审计后，生成/提交 PR 证据
node kits/evidence-dev-kit/scripts/lane-manager.mjs prepare-pr --lane issue-41-auth --issue 41 --submit

# 6. 【可选】开发者明确要求试用某车道效果 -> 零重启无缝切换到该车道热重载
node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload use --lane issue-41-auth

# 7. 开发者明确确认合入后：先同步最新 main 并检测/解决冲突
node kits/evidence-dev-kit/scripts/lane-manager.mjs sync-base --lane issue-41-auth
# 若有冲突：在对应 worktree 中解决冲突、提交，并重新运行 lane-manager.mjs verify --lane issue-41-auth

# 8. 执行已获确认的合并（默认 squash），自动刷新并切回最新 main 热重载 + 清理 worktree
node kits/evidence-dev-kit/scripts/lane-manager.mjs merge \
  --lane issue-41-auth --confirm-user-approval --cleanup
# 若走 GitHub PR 合并，追加 --github
```

---

## 3. 默认跟踪 `main` + 可切换车道预览的零重启热重载引擎

- **默认只生效已合入 `main` 的改动**：启动 `hot-reload-watch.mjs` + `hot-reload-agy.mjs` 后，热重载指针（`.dev-active-target.json`）默认锁定 `main`。未合入的并行车道开发不会干扰你当前的热重载体验。
- **按需零重启切换车道试用**：执行 `lane-manager.mjs hot-reload use --lane <id>` 后：
  - 原子更新 `.dev-active-target.json`，同步目标车道的真实插件资产到消费沙盒；
  - 常驻 `hot-reload-watch.mjs` 自动释放旧目标并重绑到目标车道继续增量编译；
  - 常驻 `hot-reload-proxy.mjs` 无缝热切换底层 MCP Worker（**无需重启 `agy` 或重连 `/mcp`**），并推送 `notifications/tools/list_changed` 与 `notifications/resources/list_changed`。
- **合入后自动切回最新 `main` 并确保新鲜度**：执行 `lane-manager.mjs merge --lane <id> --confirm-user-approval` 完成合入后，自动拉齐/重建最新 `main`、同步最新沙盒资产、递增 `switchSeq` 与 `buildId`，确保热重载立即运行最新 `main` 代码。
- **全程对开发者显式可见（四层感知）**：
  1. `hot-reload-proxy.mjs` 向 `agy` 推送标准 MCP `notifications/message` 并在 `stderr` 打印切换通知；
  2. `hot-reload-watch.mjs` 与 `lane-manager.mjs` 打印醒目切换横幅（来源 → 目标、分支、Issue `#N`、短 SHA、重建同步状态）；
  3. `lane-manager.mjs hot-reload status` 与沙盒内 `.dev-hot-reload-state.md` 随时可查当前目标与是否落后于 `main`；
  4. `rules/AGENTS.md` 强制要求 Agent 在每次切换车道试用与合入切回 `main` 时在对话中显式播报。

```bash
# 终端 1：默认监听 main 的零重启热重载（收到指针切换时自动跟切）
node kits/evidence-dev-kit/scripts/hot-reload-watch.mjs

# 终端 2：在独立消费沙盒启动常驻 agy CLI
node kits/evidence-dev-kit/scripts/hot-reload-agy.mjs

# 查看当前热重载生效目标
node kits/evidence-dev-kit/scripts/lane-manager.mjs hot-reload status
```

---

## 4. 套件架构与组件清单

| 路径 | 类型 | 职责 |
| :--- | :--- | :--- |
| `plugin.json` | Manifest | 插件清单（`name: evidence-dev-kit`, `version: 2.0.0`, `MIT`） |
| `rules/AGENTS.md` | Always-On Rule | 强 GitHub 流程、并行车道隔离、默认 `main` 可切换热重载与人工确认合入规范 |
| `hooks.json` | Lifecycle Hooks | 注册 `PreToolUse`、`PostToolUse`、`Stop` 三个机械护栏 |
| `agents/verifier.md` | Subagent | 独立只读 `@verifier` 审计员（`sandbox`, `inheritMcp: false`），审查 `SPEC.md` + Issue 验收标准 + 车道 Diff + 所有权边界 |
| `skills/evidence-review-loop/SKILL.md` | Skill | `/evidence-review-loop` 单车道 5 阶段审查、PR 证据与合入确认闭环 |
| `skills/parallel-lane-dev/SKILL.md` | Skill | `/parallel-lane-dev` 多 Agent 并行车道拆分、预览切换与串行合入工作流 |
| `scripts/lane-guard.mjs` | Module | Git worktree 探测、`<git-common-dir>` 租约原子读写、Glob 所有权匹配与重叠检测 |
| `scripts/lane-manager.mjs` | CLI / Module | 车道与热重载切换管理器（`create`/`list`/`check-overlap`/`verify`/`prepare-pr`/`sync-base`/`merge`/`remove`/`hot-reload`） |
| `scripts/gate-state.mjs` | Module | 按 `(conversationId, worktreeRoot)` 分域的原子门禁状态与车道验证回执同步 |
| `scripts/hot-reload-target.mjs` | Module | 活跃热重载目标指针读写、目标切换、最新 `main` 重建同步与显式状态横幅 |
| `scripts/hot-reload-config.mjs` | Module | 解析并严格校验 `dev-hot-reload.json`（防路径越界/软链接逃逸/原型键） |
| `scripts/hot-reload-sandbox.mjs` | Module | 构建与同步隔离开发消费沙盒（真实文件拷贝、零软链接、指针驱动） |
| `scripts/hot-reload-watch.mjs` | CLI | 动态加载目标仓库 `esbuild` 增量编译，监听目标指针自动重绑 |
| `scripts/hot-reload-proxy.mjs` | CLI / Stdio Proxy | 独立单文件 `stdio` MCP 代理，支持 `--target-pointer` 零重启热切换并发送 MCP 切换通知 |
| `scripts/hot-reload-agy.mjs` | CLI | 在独立开发沙盒中启动常驻 `agy` CLI 并展示当前生效目标 |
| `scripts/dev-safety-gate.mjs` | Hook (`PreToolUse`) | 拦截危险命令、强推 `main`、车道切回主干、Worktree 越界写入、文件所有权冲突、受保护路径与明文密钥 |
| `scripts/dev-change-tracker.mjs` | Hook (`PostToolUse`) | 按 worktree/会话分域原子记录代码改动脏状态 |
| `scripts/dev-verify-recorder.mjs` | Hook (`PostToolUse`) | 仅在真实且成功的 `npm run verify` 后清除对应 worktree 脏状态并记录 `HEAD` SHA 验证回执 |
| `scripts/dev-stop-review-gate.mjs` | Hook (`Stop`) | 扫描当前会话所有未验证脏车道，提醒补齐 `npm run verify`、`@verifier` 与 PR 证据 |
| `scripts/bootstrap-dev-repo.mjs` | CLI | 一键初始化新插件开发仓库（含 GitHub Issue & PR 模板与 `docs/SPEC.md`） |

---

## 5. 本仓库自测与发布

本仓库零第三方依赖，仅需 Node.js `>= 20` 与 `git`：

```bash
# 运行零依赖自测（使用 Node 内置 node:test）
npm test

# 严格校验插件清单与目录结构（需安装 agy CLI）
npm run validate
```

---

## License

[MIT](LICENSE)
