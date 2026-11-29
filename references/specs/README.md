# CodeForge 2.0 规格镜像（Qoder Skill）

本目录由 `tools/sync-specs.mjs` 从仓库 `specs/` 同步，**不要手改**。`node tools/build.mjs` 会在生成适配包后自动执行同步。

- 阶段：M1
- Agent Spec：10 份 draft（W0 5 + W1 5），30 份 pending
- Registry：v1，40 个角色投影，`runtime_ready=false`
- 权限矩阵：40 角色 allow / deny / requires_approval
- 路由：静态模型路由 `model-routing.v1.json`
- 示例：任务卡、任务图、状态

Qoder 仍是 1 名主管 + 4 名原生成员 + Skill 内 35 位专家，不因本镜像变成 40 个原生 Agent。运行时限制见 `qoder-adapter.md`。
