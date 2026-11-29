# Qoder M4 运行时入口（2.0）

本说明是 Qoder 适配包的本地薄入口，不连接 Qoder 外部服务，也不替代宿主执行。Qoder 原生团队仍为 **1 位主管 + 4 位成员**；35 位专家保留在 Skill 内，不宣称 40 个原生 Agent。Registry v2 的 `runtime_ready` 保持 `0`。

## 只读命令

在 2.0 包根目录执行：

```bash
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend --limit 5
node tools/qoder-runtime.mjs evidence-import
```

- `status`：读取 Registry v2、Skill 镜像和本地 usage 文件，不启动 Agent，不写状态。
- `summary`：汇总本地 usage sidecar；未知指标保持 `null`，不完整的总量不冒充完整实际值。
- `search`：只读搜索 40 个角色的 ID、岗位、职责和 Spec 路径。
- `evidence-import`：打印真实宿主证据导入流程，不执行导入。

## 真实宿主执行：evidence-import

Qoder 真实执行完成后，由操作者导出 host request/response，再交给现有 runtime-host 校验和留证：

```bash
node tools/runtime-host.mjs run \
  --request request.json \
  --response response.json \
  --state-root state/qoder \
  --evidence-root .
```

只有操作者明确作证真实宿主响应及其 usage 时，才追加 `--trusted`。`execution.source=real-host` 或 `usage.source=host-reported` 不会因薄入口自动获得信任。本地复核已有证据时使用 `execution.source=local-verified`。请求的 `adapter` 为 `evidence-import`，响应的 request/trace 必须与请求一致。

宿主未提供 usage 时，response 使用：

```json
{ "source": "unavailable" }
```

runtime-host 会规范化为 `source=unavailable`，所有缺失指标为 `null`。不得用字符数、墙钟时间或本地估算伪造 token、成本、模型 latency。

## command 只是本地命令

`adapter=command` 通过 `runtime-host.mjs` 在指定 workspace 运行本地 `.js` 脚本，不是 Qoder 宿主执行，也不得自报 `host-reported` usage。沙箱仅提供命令、参数、环境变量、目录策略与审计，**不提供 OS 级文件或网络隔离**。

## Schema 与镜像

- `host-request.schema.json` / `host-response.schema.json`：宿主契约。
- `usage-record.schema.json`：usage sidecar；`adapter_elapsed_ms` 不得冒充模型 `latency_ms`。
- `organization-memory.schema.json`：组织记忆；运行层仍需审批、分组隔离和秘密检查。
- `agent-registry.v2.json` / `model-routing.v3.json`：40 角色投影与静态路由。

Skill 的 M1 `references/specs/` 与 M4 `references/m4/` 相互独立；两者都由 `tools/sync-specs.mjs` 生成并带 SHA-256 清单，不要手改。
