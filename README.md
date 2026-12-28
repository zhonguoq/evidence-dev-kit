# Evidence-Driven Plugin Dev Kit (`evidence-dev-kit`)

> **面向 Google Antigravity (`agy`) 插件包（Plugin Bundle）研发的可复用「证据驱动审查门禁 + 零重启热重载开发引擎」套件。**  
> 零 `node_modules` 依赖、开箱即用，让开发者与未来的 AI Agent 在任意新插件仓库中 1 分钟接入同一套工程纪律、安全护栏、交叉审计与实时调试体验。

- **GitHub 仓库**: `https://github.com/zhonguoq/evidence-dev-kit`
- **当前版本**: `v1.2.0`
- **运行要求**: Node.js `>= 20.0.0`（可选：`agy` CLI 用于严格校验；目标仓库需自备 `esbuild` 用于零重启热重载）
- **许可证**: MIT

---

## 1. 给 AI Agent 的 60 秒快速上手（Quickstart for AI Agents）

如果你是接手本套件的 AI Agent，请按以下最小步骤理解并使用：

### 核心定位
- 这是一个 **插件研发工作区用的 Harness（脚手架与门禁套件）**，**不是**给终端用户使用的业务插件。
- 业务插件应放在目标仓库的 `plugins/<plugin-name>/` 下，**严禁**放进开发仓库自己的 `.agents/plugins/`。
- 本套件通过 `.agents/plugins.json` 挂载到开发仓库中，使 AI 在开发仓库内对话时自动获得：常驻开发规范、写前安全拦截、改后验证追踪、结束前未验证拦截、只读 `@verifier` 审计子代理、`/evidence-review-loop` 技能，以及零重启热重载引擎。

### 三种接入方式（复制即用）

#### 方式 1（推荐 · 新插件仓库作为 Git Submodule 引入）
```bash
git submodule add https://github.com/zhonguoq/evidence-dev-kit.git kits/evidence-dev-kit
node kits/evidence-dev-kit/scripts/bootstrap-dev-repo.mjs .
```
> 团队成员或 CI 拉取主仓库时使用 `git clone --recurse-submodules <repo-url>` 或 `git submodule update --init --recursive`。

#### 方式 2（一键拷贝脚手架，无需 Submodule）
```bash
git clone --depth 1 https://github.com/zhonguoq/evidence-dev-kit.git /tmp/edk
node /tmp/edk/scripts/bootstrap-dev-repo.mjs /path/to/your-plugin-repo
rm -rf /tmp/edk
```
`bootstrap-dev-repo.mjs` 会自动：
1. 将干净的套件文件拷贝到 `<target>/kits/evidence-dev-kit/`（自动过滤 `.git`、`.github`、`.gitignore`、`tests`、`node_modules`、`package.json`、`dist-release`）。
2. 生成 `<target>/.agents/plugins.json`（仅启用 `evidence-dev-kit`，不加载业务插件）。
3. 生成默认 `<target>/dev-hot-reload.json`、`docs/SPEC.md`、`docs/RTM.md`（若已存在则不覆盖）。

#### 方式 3（直接通过 GitHub 全局安装为 `agy` 插件）
```bash
# 先做无副作用严格校验
agy plugin validate https://github.com/zhonguoq/evidence-dev-kit --strict

# 安装（非插件开发项目可随时关闭）
agy plugin install https://github.com/zhonguoq/evidence-dev-kit
agy plugin disable evidence-dev-kit
agy plugin enable evidence-dev-kit
```

### AI 标准研发 5 步执行协议

在接入本套件的仓库中完成任何功能或 Bug 修复时，AI 必须依次执行：

1. **Spec & RTM 映射**：先读 `docs/SPEC.md` 与 `docs/RTM.md`，将改动映射到已有或新增的 `REQ-ID`（初始状态 `Planned`）。
2. **实现与防注水测试**：编写代码与真实可观测的测试；禁止 `.skip` / `.only` / `it.todo`、断言不存在的字段，或 mock 掉核心不变量。
3. **运行全量自动化门禁 `npm run verify`**：包含 `typecheck`、`lint`、自包含插件构建、单元测试、`agy plugin validate --strict`，以及独立临时目录的干净沙盒安装/切换/卸载 E2E（`scripts/sandbox-e2e.mjs`）。只有真正成功且退出码为 `0` 的 `npm run verify` 才会清除 Stop Gate。
4. **独立只读 `@verifier` 交叉审计**：调用内置 `verifier` 子代理审查测试真实性、SSRF/凭证安全、Hook protojson 契约与分发自包含性；修复所有具体问题并补充回归测试，复审至 `PASS`。
5. **证据归档与终验**：若改动 UI，补拍并检查桌面/移动端截图（零溢出、零控制台报错）；将 `docs/RTM.md` 晋升为 `Proven` 并更新 `walkthrough.md`；若修改了受追踪文件，最后再跑一次 `npm run verify`。

### 目标插件仓库推荐骨架

```text
your-plugin-repo/
├── .agents/
│   └── plugins.json               # 仅注册 kits/evidence-dev-kit（严禁放业务插件）
├── kits/
│   └── evidence-dev-kit/          # 本套件（Submodule 或脚手架拷贝）
├── plugins/
│   └── <your-plugin>/             # 可独立分发、零 node_modules 的业务插件包
│       ├── plugin.json
│       ├── hooks.json             # 原生插件必须放在插件根目录
│       ├── mcp_config.json
│       ├── rules/AGENTS.md
│       ├── skills/<skill>/SKILL.md
│       └── scripts/               # esbuild 打包的单文件 ESM 脚本
├── src/                           # 业务源码
├── tests/                         # 单元/契约/MCP/Hook 测试
├── scripts/
│   ├── build-plugin.mjs           # 用 esbuild 构建自包含脚本
│   ├── pack-plugin.mjs            # 打包并严格校验 release zip
│   └── sandbox-e2e.mjs            # 干净沙盒 install -> test -> disable/enable -> uninstall
├── docs/
│   ├── SPEC.md                    # 技术规格与 ADR
│   └── RTM.md                     # 需求追溯矩阵
├── dev-hot-reload.json            # 零重启热重载配置
└── package.json
```

推荐在目标仓库 `package.json` 中配置以下 scripts（确保 `npm run verify` 可被 `dev-verify-recorder.mjs` 识别）：

```json
{
  "scripts": {
    "dev": "node kits/evidence-dev-kit/scripts/hot-reload-watch.mjs",
    "dev:agy": "node kits/evidence-dev-kit/scripts/hot-reload-agy.mjs",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "lint": "eslint src tests scripts kits/evidence-dev-kit/scripts",
    "build": "tsc -p tsconfig.json && node scripts/build-plugin.mjs",
    "test": "vitest run",
    "validate:plugin": "agy plugin validate plugins/<your-plugin> --strict",
    "validate:devkit": "agy plugin validate kits/evidence-dev-kit --strict",
    "verify": "npm run typecheck && npm run lint && npm run build && npm test && npm run validate:plugin && npm run validate:devkit && node scripts/sandbox-e2e.mjs"
  }
}
```

---

## 2. 套件架构与组件清单

| 路径 | 类型 | 职责 | 触发方式 |
| :--- | :--- | :--- | :--- |
| `plugin.json` | Manifest | 插件清单（`name: evidence-dev-kit`, `version: 1.2.0`, `MIT`） | `agy` 自动加载 |
| `rules/AGENTS.md` | Always-On Rule | 强制开发/使用分离、Spec+RTM 先行、测试完整性、零明文密钥与 5 阶段门禁 | 每次对话常驻生效 |
| `hooks.json` | Lifecycle Hooks | 注册 `PreToolUse`、`PostToolUse`、`Stop` 三个机械护栏 | 工具调用与回合结束自动触发 |
| `agents/verifier.md` | Subagent | 独立只读 `@verifier` 审计员（`commandExecutionPolicy: sandbox`, `inheritMcp: false`） | 通过 `invoke_subagent`（`TypeName: "verifier"`）调用 |
| `skills/evidence-review-loop/SKILL.md` | Skill | 5 阶段证据驱动审查工作流 | 用户或 AI 输入 `/evidence-review-loop` |
| `scripts/dev-safety-gate.mjs` | Hook (`PreToolUse`) | 拦截危险命令、受保护路径及配置文件中的明文密钥 | `run_command` 与文件编辑前 |
| `scripts/dev-change-tracker.mjs` | Hook (`PostToolUse`) | 监听 `src/`、`plugins/`、`kits/`、`tests/`、`scripts/` 的编辑并置脏状态 | 文件编辑成功后 |
| `scripts/dev-verify-recorder.mjs` | Hook (`PostToolUse`) | 仅在真实且成功的 `npm run verify` 后清除脏状态 | `run_command` 成功后 |
| `scripts/dev-stop-review-gate.mjs` | Hook (`Stop`) | 存在未验证改动时要求 AI 继续补齐验证 | 回合结束时 |
| `scripts/bootstrap-dev-repo.mjs` | CLI | 一键初始化新插件开发仓库（支持幂等更新） | 手动执行 |
| `scripts/hot-reload-config.mjs` | Module | 解析并严格校验 `dev-hot-reload.json`（防越界/软链接逃逸/原型键） | 被热重载脚本调用 |
| `scripts/hot-reload-sandbox.mjs` | Module | 构建并同步隔离开发沙盒消费工作区（真实文件拷贝、零软链接） | 被 `watch`/`agy` 调用 |
| `scripts/hot-reload-watch.mjs` | CLI | 动态加载目标仓库 `esbuild` 增量构建并实时同步资源 | `npm run dev` |
| `scripts/hot-reload-proxy.mjs` | CLI / Stdio Proxy | 保持单条持久 `stdio` MCP 连接，文件变更时无缝重启 Worker 并推送 `list_changed` | 由沙盒 `mcp_config.json` 自动拉起 |
| `scripts/hot-reload-agy.mjs` | CLI | 在独立开发沙盒目录中启动常驻 `agy` CLI | `npm run dev:agy` |

---

## 3. 机械生命周期护栏（Hooks）细节

1. **`PreToolUse` — `dev-safety-gate.mjs`**
   - 拦截危险命令：`rm -rf /`、`rm -fr /*`、`rm --recursive --force ~`、`rm -rf $HOME`、`sudo ...`、`curl/wget ... | sh/bash/zsh`（允许安全子目录清理如 `rm -rf /tmp/xxx`、`rm -rf ~/safe-tmp`）。
   - 拦截受保护路径写入：`.git/`、`.ssh/`。
   - 拦截明文密钥写入 `plugin.json`、`mcp_config.json`、`hooks.json`、`.env.example`（覆盖 `BDUSS=`、`STOKEN=`、`Bearer ...`、JSON `"api_key"`/`"refresh_token"`/`"access_token"` 与 `.env.example` 的 `KEY=VAL`；允许空占位符与 `[REDACTED]`）。
2. **`PostToolUse` — `dev-change-tracker.mjs` & `dev-verify-recorder.mjs`**
   - 状态文件保存在 `<artifactDirectoryPath>/scratch/.evidence_dev_gate.json`，不污染业务仓库。
   - 仅当编辑命中 `(?:^|/)(?:src|plugins|kits|tests|scripts)/` 时标记 `dirty: true`。
   - **防伪造校验**：`dev-verify-recorder.mjs` 会拒绝以下情况，绝不清除脏状态：
     - 含 `|| true`、`; true` 或注释开头 `#`
     - `echo "npm run verify"` 等非直接调用命令（仅按 `&&` / `;` 切分后存在以 `npm run verify` 开头的段才算）
     - 非零 `exitCode`、`error` 字段、`Command exited with code != 0`
     - 仍在后台运行（`running as a background task`）
3. **`Stop` — `dev-stop-review-gate.mjs`**
   - 若 `dirty === true` 且 `terminationReason === "NO_TOOL_CALL"`，返回 `{"decision": "continue", "reason": "..."}` 提醒先完成 `npm run verify`、独立审计和文档更新。
   - 通过 `continuationActive` 守卫确保每轮最多提醒一次，防止死循环。

---

## 4. 零重启热重载引擎（Zero-Restart Dev Mode）

开发 MCP 插件时，无需每次改代码就重启 `agy` 或重连 `/mcp`：

```bash
# 终端 1：监听 src/ 并通过目标仓库的 esbuild 增量编译 + 同步沙盒文件
node kits/evidence-dev-kit/scripts/hot-reload-watch.mjs

# 终端 2：在独立临时沙盒消费工作区启动常驻 agy CLI
node kits/evidence-dev-kit/scripts/hot-reload-agy.mjs
```

### 工作原理
- `hot-reload-sandbox.mjs` 在 `<os.tmpdir()>/<sandboxName>/` 下建立真实 `git init` 的隔离消费工作区，将业务插件以**真实文件（零软链接）**同步至 `consumer-workspace/dev-plugins/<pluginName>/`，并在其 `mcp_config.json` 中把目标 MCP Server 替换为 `hot-reload-proxy.mjs`（同时保留其他 `mcpServers` 条目）。
- `hot-reload-proxy.mjs` 与 `agy` 保持一条持久 `stdio` 连接；监听目标脚本及其 `realpath` 和 `.dev-build-status.json`：
  - 代码重新编译后自动重启底层 Worker、重放 `initialize` / `notifications/initialized` 握手，并主动推送 `notifications/tools/list_changed` 与 `notifications/resources/list_changed`。
  - 编译或启动出错时不会断开 MCP 会话，而是把错误详情直接返回在 `tools/call` / `resources/read` 响应中；修复保存后自动恢复。

### `dev-hot-reload.json` 配置参考

```json
{
  "pluginName": "my-plugin",
  "pluginDir": "plugins/my-plugin",
  "sandboxName": "my-plugin-dev-sandbox",
  "sandboxEnvVar": "DEV_HOT_RELOAD_SANDBOX",
  "mcpServerKey": "api",
  "mcpTargetScript": "scripts/mcp-server.mjs",
  "buildCommand": "scripts/build-plugin.mjs",
  "esbuildTargets": [
    {
      "label": "mcp-server.mjs",
      "entry": "src/index.ts",
      "outfile": "plugins/my-plugin/scripts/mcp-server.mjs"
    }
  ],
  "watchAssetDirs": [".", "skills", "rules", "scripts"],
  "mcpEnv": {},
  "dataDirEnvVar": "PLUGIN_DATA"
}
```

**内置安全约束**：
- 所有相对路径均通过 `assertInsideRoot`（含 `realpathSync` 软链接目标解析）强制限制在仓库根目录内。
- 拒绝 `pluginDir === repoRoot`、`sandboxName` 含路径分隔符，以及 `mcpServerKey` 为 `__proto__` / `constructor` / `prototype`。
- `esbuild` 从目标仓库动态 `createRequire(package.json)` 加载，确保本套件自身永远保持零依赖。

---

## 5. 独立只读 `@verifier` 与 `/evidence-review-loop`

- **调用 `@verifier` 子代理**：
  - 在完成开发与 `npm run verify` 后，使用 `invoke_subagent`（`TypeName: "verifier"`）对本次改动做独立交叉审计。
  - 审查重点：测试完整性（禁 `.skip`/空断言/伪 mock）、凭证与 SSRF 边界、Hook protojson 字段契约、开发与使用分离、干净沙盒安装可卸载性。
  - 固定输出：`PASS` / `FAIL` 结论、按 `REQ-ID` 汇总表，以及带文件行号、复现步骤与最小修复建议的问题清单。
- **使用 `/evidence-review-loop` 技能**：
  - 直接在对话中输入 `/evidence-review-loop`，Agent 将按 `Spec/RTM → 自动化验证 → 干净沙盒分发检查 → @verifier 交叉审计 → 证据与 RTM 更新` 五个阶段闭环执行。

---

## 6. 本仓库自测与发布

本仓库零第三方依赖，仅需 Node.js `>= 20`：

```bash
# 运行零依赖自测（使用 Node 内置 node:test）
npm test

# 严格校验插件清单与目录结构（需安装 agy CLI）
npm run validate
```

### 发布打包注意事项
若手动打包分发 `.zip`，请排除仓库研发元数据文件（GitHub Actions CI 已自动处理）：

```bash
zip -rq dist-release/evidence-dev-kit-v1.2.0.zip . \
  -x '.git' '.git/*' '.github/*' 'tests/*' '.gitignore' 'package.json' 'dist-release/*' 'node_modules/*'
agy plugin validate dist-release/evidence-dev-kit-v1.2.0.zip --strict
```

---

## License

[MIT](LICENSE)
