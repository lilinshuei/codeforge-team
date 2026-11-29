import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MEMORY_DIR = path.join(ROOT, 'memory');
const MEMORY_FILE = path.join(MEMORY_DIR, 'entries.jsonl');
const SECRET_PATTERNS = [
  /password\s*[:=]\s*\S+/i,
  /api[_-]?key\s*[:=]\s*\S+/i,
  /token\s*[:=]\s*[A-Za-z0-9._-]{12,}/i,
  /sk-[A-Za-z0-9]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const SCOPE_BY_PREFIX = {
  P: 'project',
  F: 'failure-cases',
  E: 'patterns',
  Q: 'organization',
  A: 'agent',
};

function entry(id, title, text, tags, source_task = 'CF-2026-201', confidence = 0.9) {
  return {
    schema: 'codeforge.memory/v1',
    id,
    scope: SCOPE_BY_PREFIX[id.split('-')[1]],
    title,
    text,
    tags,
    source_task,
    confidence,
    synthetic: true,
    created_at: '2026-11-23T00:00:00.000Z',
  };
}

export const SEED_ENTRIES = [
  entry('MEM-P-001', 'M1 试点只证明编排，不证明业务交付', 'M1 的 5 个试点任务是流水线夹具，验证状态、权限、路由与门禁；不得对外宣称真实 LLM 多 Agent 业务交付。', ['mem-01', 'pilot', 'honesty', 'synthetic']),
  entry('MEM-P-002', 'runtime_ready 在真实运行前保持 0', '40 个角色的 registry 可以完成，但 runtime_ready=false；只有真实 Agent 运行、健康检查与证据回传后才可改为 true。', ['mem-02', 'registry', 'runtime', 'honesty']),
  entry('MEM-P-003', 'Spec 镜像固定 27 个文件', 'Qoder 适配器镜像 10 份 draft Spec、5 个 schema、3 个示例和 9 个支撑文件，共 27 个，构建时同步并校验哈希。', ['mem-03', 'specs', 'mirror', 'qoder']),
  entry('MEM-P-004', '高风险工具永不直接 allow', 'deployment.production、secret.read、database.migration 等 8 个高风险工具只能进入 requires_approval，不能直接写入任务卡 allowed。', ['mem-04', 'permissions', 'high-risk', 'approval']),
  entry('MEM-P-005', 'Tier 决定最小与最大编队', 'lite 1–4 人、standard 5–8 人、full 9–40 人；编队规模不等于并发，并发由 concurrency policy 单独限制。', ['mem-05', 'tier', 'routing', 'concurrency']),
  entry('MEM-F-001', '环检测必须在派发前执行', '任务图存在环时 topoSort 应拒绝执行；M1 负例通过追加 I→A 边验证 detectCycle 能报出完整环路径。', ['mem-06', 'failure', 'cycle', 'task-graph']),
  entry('MEM-F-002', '并发上限必须拒绝而不是排队假成功', '当运行节点数达到 soft 上限时，startNode 返回明确错误并列出 running 节点；调度器不得把拒绝伪装成成功。', ['mem-07', 'failure', 'concurrency', 'scheduler']),
  entry('MEM-F-003', 'Token 耗尽时停止新 Agent', '预算达到 100% 后只允许收尾当前运行节点；任何新 Agent 启动都必须被拒绝，并记录预算原因。', ['mem-08', 'failure', 'token-budget', 'guard']),
  entry('MEM-F-004', '工作区合并必须检测冲突', '两个节点修改同一基线文件时，第二个合并必须报告 conflict 并拒绝覆盖；不能以最后写入者获胜。', ['mem-09', 'failure', 'worktree', 'merge']),
  entry('MEM-F-005', '沙箱拒绝 PowerShell 与路径逃逸', 'M2 沙箱只允许 node 执行工作区内脚本；powershell、绝对路径、.. 与 shell 元字符必须被拒绝并审计。', ['mem-10', 'failure', 'sandbox', 'escape']),
  entry('MEM-E-001', '交接使用五字段结构', '节点交接固定为 decision、evidence、changed_files、risks、next_action，禁止只传整段聊天上下文。', ['mem-11', 'handoff', 'structure', 'context']),
  entry('MEM-E-002', '先检索再全量读取', '节点启动时先用 context index 检索 3–8 个相关文件，再决定是否扩大读取；默认不加载整个仓库。', ['mem-12', 'context', 'retrieval', 'tokens']),
  entry('MEM-E-003', '目录工作区替代 git worktree', '当前仓库不是 git 仓库，M2 使用目录级隔离工作区、基线哈希、diff 与合并门禁实现等价隔离证据。', ['mem-13', 'worktree', 'isolation', 'directory']),
  entry('MEM-E-004', '每节点完成即写检查点', '节点完成、证据落盘后立即写节点级检查点；崩溃恢复先读检查点，再决定重跑或续跑。', ['mem-14', 'checkpoint', 'recovery', 'evidence']),
  entry('MEM-Q-001', '门禁结论必须绑定证据', '测试、安全、交付门禁的通过结论必须引用可校验文件与哈希；没有证据的“已完成”不进入交付。', ['mem-15', 'quality', 'gate', 'evidence']),
  entry('MEM-Q-002', '权限取角色与任务卡交集', '角色 allow 是能力上限，任务卡 allowed 是任务范围；两者同时满足才放行，任务卡 denied 永远优先。', ['mem-16', 'permission', 'scope', 'policy']),
  entry('MEM-Q-003', '安全审计不替代渗透测试', '静态权限与沙箱审计只能证明策略执行，不能证明系统无漏洞；渗透测试仍需独立执行并记录范围。', ['mem-17', 'security', 'audit', 'limits']),
  entry('MEM-A-001', '规划 Agent 早读记忆', '规划节点在拆解前读取 failure-cases 与 patterns，避免重复已知失败；读取结果写入节点上下文清单。', ['mem-18', 'agent', 'planner', 'memory']),
  entry('MEM-A-002', '实现 Agent 晚写记忆', '实现节点先完成改动与测试，再把可复用经验写入 memory；未验证的猜测不得写入长期记忆。', ['mem-19', 'agent', 'builder', 'memory']),
  entry('MEM-A-003', '评审 Agent 先查交接完整性', '评审节点先校验 handoff 五字段与证据哈希，再评审内容；交接缺失直接退回，不进入内容评审。', ['mem-20', 'agent', 'reviewer', 'handoff']),
];

export function writeMemory(entries = SEED_ENTRIES) {
  fs.mkdirSync(MEMORY_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, `${entries.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
  return MEMORY_FILE;
}

export function loadMemory(file = MEMORY_FILE) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function validateMemoryEntry(value) {
  const errors = [];
  if (!value || typeof value !== 'object') return { ok: false, errors: ['entry 不是对象'] };
  if (value.schema !== 'codeforge.memory/v1') errors.push('schema 非法');
  if (!/^MEM-[A-Z0-9-]+$/.test(value.id ?? '')) errors.push('id 非法');
  if (!['task', 'agent', 'group', 'project', 'organization', 'failure-cases', 'patterns'].includes(value.scope)) {
    errors.push('scope 非法');
  }
  if (typeof value.title !== 'string' || value.title.length < 4) errors.push('title 过短');
  if (typeof value.text !== 'string' || value.text.length < 10) errors.push('text 过短');
  if (!Array.isArray(value.tags) || value.tags.length === 0) errors.push('tags 缺失');
  if (typeof value.source_task !== 'string' || value.source_task.length < 1) errors.push('source_task 缺失');
  if (typeof value.confidence !== 'number' || value.confidence < 0 || value.confidence > 1) errors.push('confidence 非法');
  if (typeof value.synthetic !== 'boolean') errors.push('synthetic 缺失');
  if (Number.isNaN(Date.parse(value.created_at))) errors.push('created_at 非法');
  const combined = `${value.title ?? ''} ${value.text ?? ''} ${(value.tags ?? []).join(' ')}`;
  if (SECRET_PATTERNS.some((pattern) => pattern.test(combined))) errors.push('包含疑似密钥或密码');
  return { ok: errors.length === 0, errors };
}

export function sanitizeMemoryText(text) {
  let output = String(text);
  const redactions = [];
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(output)) {
      redactions.push(pattern.source);
      output = output.replace(pattern, '[REDACTED]');
    }
  }
  return { text: output, redactions };
}

function tokenize(text) {
  const lower = text.toLowerCase();
  const words = lower.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
  const chinese = lower.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const grams = [];
  for (const chunk of chinese) {
    for (let index = 0; index < chunk.length - 1; index += 1) grams.push(chunk.slice(index, index + 2));
  }
  return [...new Set([...words, ...chinese, ...grams])];
}

export function searchMemory(entries, query, options = {}) {
  const limit = options.limit ?? 5;
  const terms = tokenize(query);
  if (terms.length === 0) return [];
  const scored = [];
  for (const item of entries) {
    if (options.scope && item.scope !== options.scope) continue;
    const tags = item.tags.map((tag) => tag.toLowerCase());
    const title = item.title.toLowerCase();
    const text = item.text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (tags.some((tag) => tag === term || tag.includes(term))) score += 4;
      if (title.includes(term)) score += 2;
      if (text.includes(term)) score += 1;
    }
    if (score > 0) scored.push({ ...item, score });
  }
  return scored.sort((a, b) => b.score - a.score || b.confidence - a.confidence).slice(0, limit);
}

export function retrievalCases(entries) {
  return entries.map((item) => {
    const query = item.tags[0];
    const hits = searchMemory(entries, query, { limit: 3 });
    return {
      id: item.id,
      query,
      expected: item.id,
      top: hits[0]?.id ?? null,
      ok: hits[0]?.id === item.id,
      returned: hits.map((hit) => hit.id),
    };
  });
}

export function memorySummary(entries) {
  const byScope = {};
  for (const item of entries) byScope[item.scope] = (byScope[item.scope] ?? 0) + 1;
  return {
    total: entries.length,
    by_scope: byScope,
    synthetic: entries.every((item) => item.synthetic === true),
    min_confidence: Math.min(...entries.map((item) => item.confidence)),
  };
}

export const MEMORY_FILE_PATH = MEMORY_FILE;