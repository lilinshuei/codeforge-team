<div align="center">

<img src="assets/banner.svg" alt="CodeForge Team — 40-agent software delivery team" width="100%">

# CodeForge Team 3.0

**One sentence in. A 40-person software delivery team out.**

From requirement to launch, four groups move together: Product Planning, Engineering, Quality & Security, Experience & Delivery. Version 3.0 adds M0–M4 specifications, a context engine, local runtime tools and a 4.0 orchestration candidate.

[![License](https://img.shields.io/badge/license-MIT-2ea44f?style=flat-square)](LICENSE)
[![Version](https://img.shields.io/badge/version-3.0.0-6f42c1?style=flat-square)](CHANGELOG.md)
[![npm](https://img.shields.io/npm/v/codeforge-team?style=flat-square)](https://www.npmjs.com/package/codeforge-team)
[![Agents](https://img.shields.io/badge/agents-40-6f42c1?style=flat-square)](references/team.json)
[![Skill](https://img.shields.io/badge/format-SKILL.md-0969da?style=flat-square)](SKILL.md)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-1f6feb?style=flat-square)](https://github.com/topics/dsh-plugin)
[![No Dependencies](https://img.shields.io/badge/dependencies-0-lightgrey?style=flat-square)](#repository-layout)
[![Runtime status](https://img.shields.io/badge/runtime_ready-0-lightgrey?style=flat-square)](#runtime-status--limits)

[30-second setup](#30-second-setup) · [What's new](#whats-new-in-30) · [Roster](#roster) · [How it works](#how-it-works) · [Compatibility](docs/COMPATIBILITY.md) · [简体中文](README.zh-CN.md)

</div>

> **If you think playing with Agents means you never have to worry about your PC's performance, try this Agent team — and tell them to go full throttle!**
>
> **你觉得自己玩 Agent 就可以不要考虑 PC 性能消耗的话，就来试试这个 Agent 团吧！记得叫他们火力全开！**

---

## Why a team

A single agent tends to do everything itself: write the spec, write the code, and then declare the code correct. Long sessions erode constraints, and "it ran once" gets promoted to "it is verified".

CodeForge changes the **organization**, not the model:

- Requests go to one lead. The lead dispatches only to four group leads. Group leads dispatch to specialists. No skipping levels, no private contract changes between groups.
- Every stage has an explicit exit condition. The quality gate must pass before delivery.
- Every delivery carries evidence: commands, logs, test results, API responses, screenshots, or file paths. A "done" without evidence is rejected.

It is not another model and not a toolset. It is a portable **delivery protocol** written as a `SKILL.md` skill.

## 30-second setup

### 1. Install

**Option A: from GitHub (recommended for 3.0)**

```powershell
dsh plugin --profile web add github:lilinshuei/codeforge-team
```

Use `--profile desktop` for the desktop app; restart DSH after installing. This installs the current 3.0 source from `main`.

**Option B: npm registry**

```powershell
dsh plugin --profile web add codeforge-team
```

The registry currently serves **1.0.2**. Version 3.0 has not been published to npm yet, so use the GitHub command above if you want the new runtime specs and tools. In the DSH desktop "Add plugin" dialog, enter only the package name, never the whole command.

**Option C: copy the skill manually**

DeepSeek Harness scans `skills/<name>/SKILL.md` (non-recursive). Drop the whole directory into the skills root.

```bash
git clone https://github.com/lilinshuei/codeforge-team.git
mkdir -p ~/.dsh/skills
cp -r codeforge-team ~/.dsh/skills/
```

Windows PowerShell:

```powershell
git clone https://github.com/lilinshuei/codeforge-team.git
New-Item -ItemType Directory -Force "$HOME\.dsh\skills" | Out-Null
Copy-Item -Recurse -Force .\codeforge-team "$HOME\.dsh\skills\"
```

The final path should be `~/.dsh/skills/codeforge-team/SKILL.md`. For a single project, use `<project>/.dsh/skills/codeforge-team/`. Qoder users can copy the same directory to `~/.qoder-cn/skills/codeforge-team`.

### 2. Self-check

Start a new session and say:

> Use CodeForge Team for a self-check: report the roster, the current tier, and the next step.

It should report the 40-person organization, the four group leads and the tier logic, then wait for real work.

### 3. Start working

```text
Use CodeForge Team to fix the error on the login page.               # lite tier
Use CodeForge Team to add order export to the admin, full workflow. # standard tier
Use CodeForge Team, full mode, build a membership mini-program from
scratch — all four groups must deliver.                             # full tier
```

You do not pick a tier. The lead scores the task, broadcasts the formation, and starts:

```text
[Formation] Standard · 11 people · 3 waves · score 8/18 (multi-module + integration)
[Waves] plan: Product 4 → build: Engineering 5 → gate: Quality 2
[Escalation] ≥3 parallel groups or production risk auto-upgrades; say "full mode" to go all-in now
```

## What's new in 3.0

Version 3.0 keeps the 40-person protocol and adds the technical foundation around it:

- **M0–M3 runtime source** — registry versions, task graphs, orchestrator, scheduler, permission gate, sandbox policy, read-only memory, checkpoints, token budget, quality gates, auto-repair experiments, evaluator, dedupe and ROI ledger.
- **M4 specifications** — host request/response contracts, context packs, organization memory, release evidence, registry runtime and tool schemas. M1 and M4 specs are versioned independently under `references/specs/` and `references/m4/`.
- **3.0 context engine** — builds a Context Pack with source SHA-256, sensitivity, TTL, visibility and mandatory files. It fails closed when a required file is missing, stale, unauthorized or over budget.
- **4.0 orchestration candidate** — decision ledger, security router, workspace leases, merge queue, role lifecycle and dynamic cells. These modules plan and audit; they do not launch 40 processes.
- **Sanitized public source** — no publisher email, local absolute paths, runtime state or generated release archives. The skill mirror and runtime root are kept in sync.

The runtime is intentionally marked `runtime_ready=0`: it is a local technical skeleton with synthetic evidence, not a production multi-agent orchestrator. See [runtime status & limits](#runtime-status--limits).

## Roster

One lead plus 35 specialists in four groups.

<details>
<summary><b>Expand all 40 roles</b></summary>

| Role ID | Name | Title | Group |
|---|---|---|---|
| `codeforge-team-lead` | 沈砺 | Head of Project Development | Lead |
| `product-planning-lead` | 顾砚 | Product Planning Lead | Product Planning |
| `engineering-lead` | 程启 | Engineering Lead | Engineering |
| `quality-security-lead` | 卫衡 | Quality & Security Lead | Quality & Security |
| `experience-delivery-lead` | 颜作 | Experience & Delivery Lead | Experience & Delivery |
| `requirement-analyst` | 闻需 | Requirements Analyst | Product Planning |
| `product-manager` | 明策 | Product Manager | Product Planning |
| `ux-researcher` | 察言 | UX Researcher | Product Planning |
| `interaction-designer` | 织径 | Interaction Designer | Product Planning |
| `visual-designer` | 绘真 | Visual Designer | Product Planning |
| `market-researcher` | 观澜 | Market & Competitive Researcher | Product Planning |
| `product-analyst` | 数衡 | Product Data Analyst | Product Planning |
| `monetization-strategist` | 谋商 | Monetization Strategist | Product Planning |
| `agile-coach` | 齐程 | Agile Delivery Coach | Product Planning |
| `solution-architect` | 承重 | Solution Architect | Engineering |
| `frontend-engineer` | 纪页 | Frontend Engineer | Engineering |
| `backend-engineer` | 镇岳 | Backend Engineer | Engineering |
| `fullstack-prototyper` | 速成 | Full-stack Prototyper | Engineering |
| `database-engineer` | 存真 | Database Engineer | Engineering |
| `api-integrator` | 连城 | API & Integration Engineer | Engineering |
| `crossplatform-engineer` | 通端 | Cross-platform & Mini-program Engineer | Engineering |
| `website-builder` | 立站 | Website Builder | Engineering |
| `devops-engineer` | 布阵 | DevOps & Deployment Engineer | Engineering |
| `code-reviewer` | 审微 | Code Reviewer | Quality & Security |
| `refactoring-engineer` | 砺旧 | Refactoring Engineer | Quality & Security |
| `qa-engineer` | 验真 | QA Engineer | Quality & Security |
| `test-automation-engineer` | 机验 | Test Automation Engineer | Quality & Security |
| `security-code-auditor` | 守码 | Security Code Auditor | Quality & Security |
| `vulnerability-pentester` | 破阵 | Vulnerability & Penetration Tester | Quality & Security |
| `performance-engineer` | 迅流 | Performance Engineer | Quality & Security |
| `accessibility-reviewer` | 通达 | Accessibility & Compatibility Reviewer | Quality & Security |
| `release-gatekeeper` | 守关 | Release Gatekeeper | Quality & Security |
| `ui-implementation-engineer` | 落墨 | UI Implementation Engineer | Experience & Delivery |
| `creative-motion-engineer` | 流光 | Motion & Creative Coding Engineer | Experience & Delivery |
| `data-viz-engineer` | 图观 | Data Visualization Engineer | Experience & Delivery |
| `technical-writer` | 笔正 | Technical Writer | Experience & Delivery |
| `delivery-manager` | 定盘 | Delivery & Launch Manager | Experience & Delivery |
| `seo-growth-engineer` | 扬帆 | SEO & Growth Engineer | Experience & Delivery |
| `presentation-designer` | 呈见 | Presentation Designer | Experience & Delivery |
| `customer-success-engineer` | 护行 | Customer Success Engineer | Experience & Delivery |

Names are fictional labels for stable references; each role's full prompt lives in [`references/agents/`](references/agents/).

</details>

## How it works

### Six stages, each with a gate

| Stage | Owner | Output | Exit condition |
|---|---|---|---|
| Intake & classification | Team lead | Task card | Observable goal, bounded scope, risks graded |
| Planning | Product Planning Lead | PRD, approach, milestones, acceptance checklist | Every requirement has acceptance criteria |
| Architecture & implementation | Engineering Lead | Architecture decisions, runnable code, migration and deployment notes | Real entry point starts; critical paths pass |
| Quality gate | Quality & Security Lead | Review, test, security and performance reports, release decision | No high-severity issues, or a written waiver; tests carry evidence |
| Experience delivery | Experience & Delivery Lead | UI, motion, docs, launch and demo materials | Users can operate it; docs can be followed |
| Final review & retrospective | Team lead | Delivery package, evidence chain, residual risks | Every acceptance item has a conclusion |

Any stage can send work back — but only with a clear reason and a list of the missing evidence.

### Three tiers, chosen automatically

Six dimensions, 18 points total: scope, parallel workflows, deliverables, risk, uncertainty, verification cost.

| Score | Tier | Formation |
|---|---|---|
| 0–5 | Lite | 1 lead + 1 group lead + 2–4 specialists |
| 6–11 | Standard | 1 lead + 2–3 group leads + 6–10 specialists |
| 12–18 | Full | All 40 in the plan, executed in waves |

Tier selection is not final: ≥3 groups with real deliverables, ≥9 task cards, or production/security requirements automatically escalates one tier and broadcasts it. If the user names a tier, the user wins.

**Full tier ≠ 40 concurrent threads.** It means all 40 are in the plan with task cards, delivered in `plan → build → gate → deliver` waves; concurrency still obeys the host.

### Task cards and delivery bundles

Dispatch must fill in every field: goal, inputs, constraints, deliverables, evidence, acceptance, risks, deadline. A missing field is sent back — no guessing.

Delivery must include: artifact paths, an evidence list, item-by-item acceptance results, residual risks, and a recommendation for the next step.

## Design principles

1. **Layered reporting, no skipping levels.** The lead only dispatches to group leads; group leads only dispatch to specialists; cross-group dependencies go through the lead.
2. **Evidence first.** "It ran once" is not verification; commands, logs, tests and screenshots are.
3. **Scale on demand.** A small fix does not pull in 40 people; escalation never waits for the user to confirm again.
4. **Stable contracts.** Task cards and delivery bundles keep the same shape across hosts and waves.
5. **Portable protocol.** The organization protocol is separate from platform adapters; changing hosts does not change the workflow.

## Repository layout

```text
codeforge-team/
├── SKILL.md                    # skill entry: when to use, how to score, how to dispatch
├── team.json                   # canonical runtime source of truth
├── ONBOARDING.md               # 30-second setup and common misunderstandings
├── agents/                     # 40 canonical runtime role prompts
├── protocol/                   # canonical runtime protocol
├── specs/                      # M1/M4 schemas, policies and context indexes
├── tools/                      # local runtime, validation, context and governance tools
├── references/                 # self-contained skill mirror
│   ├── team.json
│   ├── agents/
│   ├── protocol/
│   ├── specs/
│   └── m4/
├── lib/index.js                # DSH plugin adapter (zero dependencies)
├── cordis.patch.yml            # DSH mount declaration
├── docs/
│   ├── INSTALL.md
│   ├── ARCHITECTURE.md
│   ├── COMPATIBILITY.md
│   └── COMPATIBILITY.zh-CN.md
├── examples/demo.md
└── .github/workflows/validate.yml
```

The runtime root and the `references/` skill mirror deliberately contain matching copies of `team.json`, `agents/`, `protocol/` and `ONBOARDING.md`. CI checks that they do not drift.

## Compatibility

CodeForge 3.0 runs in four modes: bundled adapter, manual native subagents, instruction-only, and prompt-only role-play.

| Level | Hosts | What you get |
|---|---|---|
| **Bundled adapter** | DeepSeek Harness, Qoder, WorkBuddy, Claude Code, Codex CLI | Direct install path, or adapter source included in this repo |
| **Manual native** | ZCode, OpenCode, Kimi Code, Kiro, Google Antigravity, Grok Build, MiniMax Code | Host supports custom agents/subagents; import the Markdown definitions manually |
| **Instruction-only** | Gemini CLI | Can follow the protocol; native subagents depend on the client version |
| **Prompt-only** | Grok chat, Doubao, any Markdown-capable model | Sequential role-play; no tool execution or real parallelism |

MiniMax Coding Plan is a model plan, not a host; use it through MiniMax Code or a compatible client. Grok Build and the Grok chat bot are also different products: only the former is a coding-agent host.

Prebuilt adapter archives are not shipped in this source release. WorkBuddy, Claude Code and Codex adapter source is included, but `tools/build.mjs` is a maintainer path that expects historical `dist/` archives; the Skill and runtime source work without them.

See the full matrix, setup notes and official references in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) ([中文](docs/COMPATIBILITY.zh-CN.md)).

## Runtime tools

Run these from the repository root:

```bash
node tools/validate-source.mjs
node tools/qoder-runtime.mjs status
node tools/qoder-runtime.mjs summary --root state/qoder
node tools/qoder-runtime.mjs search --query backend
node tools/qoder-runtime.mjs context
node tools/qoder-runtime.mjs evidence-import
```

`state/` is generated locally and is not shipped. `evidence-import` accepts request/response evidence exported by the operator; it does not pretend that a local command is host execution.

## Runtime status & limits

- `runtime_ready=0`.
- Pilot evidence is synthetic or locally generated, not real LLM multi-agent business delivery.
- The sandbox is a policy/allowlist layer, not OS-level isolation.
- Dynamic routing uses local health data, not verified provider API health.
- Host usage stays `unavailable` / `null` when the host does not provide it.
- No mode guarantees 40 concurrent agents; concurrency is bounded by the host and account.
- The WorkBuddy adapter requires `CODEFORGE_WORKBUDDY_SRC`; client import smoke testing is still pending.

## FAQ

**Will it spin up 40 agents at once?**
No. It scores the task by default. For full scale, say "full mode" or "all 40" explicitly.

**Will it change my code directly?**
It writes files, but only within the task card's `constraints`. Run it on a dedicated branch, commit in small steps, and review the delivery yourself. Process constraints are not a sandbox.

**Do I need extra API keys?**
No. It uses the model and tools the host already has.

**Why the `dsh-plugin` topic?**
So it can be found in the DeepSeek Harness ecosystem. Strictly speaking it is a skill, not a plugin; if your marketplace only accepts `apply(ctx)` plugins, install it as a skill instead.

**Is version 3.0 on npm?**
Not yet. The registry currently serves 1.0.2. Install 3.0 from GitHub with `dsh plugin --profile web add github:lilinshuei/codeforge-team`, or clone the repo.

**Is the runtime production-ready?**
No. `runtime_ready=0`. The tools are a local technical skeleton with synthetic evidence and policy-level sandboxing; they do not provide OS isolation or verified LLM billing.

**Can I make it a 20-person team, or add my own roles?**
Yes. Edit `references/team.json` and add `references/agents/<id>.md`; keep `id`, `reports_to` and `group` consistent. CI checks consistency.

**How do I control cost?**
Use the lite tier; save "full" for tasks that truly need parallel groups. Full-tier concurrency is still bounded by the host.

## Contributing

Improvements to roles, protocol corrections and real-world feedback are welcome. Read [CONTRIBUTING.md](docs/CONTRIBUTING.md) first.

If this team delivered something for you, a Star is appreciated.

## License

[MIT](LICENSE) © 2026 lilinshuei

Not affiliated with DeepSeek. DeepSeek Harness is a project of its respective owners.
