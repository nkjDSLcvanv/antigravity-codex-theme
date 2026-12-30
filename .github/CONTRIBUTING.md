# 贡献指南 / Contributing

欢迎提交 Issue 与 Pull Request。动手改代码前，建议先花一分钟了解项目边界与验证方式，避免返工。

*Thanks for contributing! Please review the scope and checks below before opening a PR.*

## 项目边界 / Project Scope

- **纯本地、轻量级 UI / CDP 层增强**：不修改 Antigravity 安装包，通过本机 CDP 实时注入。
- **不承接范围**：周期性外部联网请求、第三方账号或凭证管理、宿主网络/代理配置、Language Server 底层改动。
- **聚焦与克制**：单个 PR 尽量聚焦一个真实问题，控制改动面与维护成本；涉及新模块或较大结构调整时，建议先开 Issue 讨论再动手。

*Keep PRs focused on a single real issue within pure local UI/CDP scope (no periodic external polling, third-party credentials, host proxy routing, or Language Server changes). Open an issue first for larger proposals.*

## 开发与验证 / Development & Verification

- **Node.js**：需要 `>= 22.13.0`（GitHub Actions CI 运行在 Node `22.14.0`，涉及 `node:sqlite` 等特性时请兼顾 Node 22 兼容）。
- **核心清单与换行**：改动 `core/` 下任意文件后，请运行 `node install.mjs build-manifest` 同步 `core/manifest.json`，并保持 **LF 换行**（`.gitattributes` 已约定 `eol=lf`，避免 Windows CRLF 引起哈希漂移）。
- **提交前命令**：

```bash
node install.mjs build-manifest
npm run check
npm test
```

- **无需手动改版号与文档计数**：PR 中不必顺手修改版本号或 `README.md` 里的测试总数，合并后由维护者统一同步。

## 关键约束 / Key Conventions

- **运行时模块（`core/runtime/*.js`）**：主窗口逻辑须使用 `if (!IS_SWARM_PLUGIN_FRAME)` 隔离 Swarm 插件子 iframe，并向 `window.__ag_cleanup_fns` 注册清理函数，防止热重载残留监听或定时器。
- **汉化词典（`core/i18n.json` 与 `core/runtime/60-i18n-engine.js`）**：
  - 英文模型名（`Gemini`、`Claude`、`Orchestrator` 等）、套餐品牌（`Google AI Ultra`）及徽标（`New` / `Neon Banana`）保持英文不翻；思考力度挡位英文裸词（`Minimal` / `Low` / `Medium` / `High` / `Extra` / `Extra High` / `XHigh` / `Max`）严禁加入全局 `core/i18n.json`（仅在 `model-selector-*` 容器内按上下文翻译）。
  - Antigravity `2.43.0+` 原生简体中文生效且无有效自定义覆写时，主窗口会自动零开销让路，常规版本升级不再追补静态词条，仅处理官方中文兼容与 Swarm 看板漏翻。
  - 其他高风险短词同样不要直接放进全局 `core/i18n.json`，应在 `resolveContextualDictTranslation` 中按 `data-testid` 容器限定并同步加入 `CONTEXTUAL_EXACT_KEYS`；避免大小写重复键。
- **测试与跨平台**：优先复用 `tests/helpers/` 下的夹具与依赖注入，不依赖宿主机真实进程或未 mock 的全局状态；涉及文件路径、Shell 转义或进程信号时请兼顾 macOS / Windows / Linux。
