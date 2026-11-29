# CodeForge M4 Qoder 运行时规格镜像

本目录由 `tools/sync-specs.mjs` 生成，不要手改。M1 的 `../specs/` 27 文件口径保持不变，M4 使用独立镜像。

- Registry v2：40 个角色投影，40 份 draft Spec，`runtime_ready=0`
- Routing v3：40 条静态角色路由
- Host 契约：request / response / usage / organization-memory schema
- 运行入口：[`specs/m4/qoder-runtime.md`](specs/m4/qoder-runtime.md)

在 2.0 包根目录运行：

```bash
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs evidence-import
```

真实 Qoder 宿主执行通过 `runtime-host.mjs` 的 `evidence-import` 留证；`command` 只是本地命令。宿主 usage 缺失时为 `unavailable` / `null`，不得估算。Qoder 原生仍是 1+4，35 位专家在 Skill 内，不是 40 个原生 Agent；命令沙箱不提供 OS 隔离。
