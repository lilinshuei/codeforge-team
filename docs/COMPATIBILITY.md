# Host compatibility

CodeForge 3.0 is a portable Markdown protocol plus a set of local runtime tools. It can run in four modes:

- **Bundled adapter** — this repo contains the conversion or install path.
- **Manual native** — the host supports custom agents/subagents; import the Markdown definitions yourself.
- **Instruction-only** — the host can follow `SKILL.md` / `AGENTS.md`, but native subagents are not guaranteed.
- **Prompt-only** — a chat model can role-play the team sequentially, with no tool execution or real parallelism.

## Support matrix

| Host | Level | Native subagents | How to use | Notes |
|---|---|---|---|---|
| **DeepSeek Harness** | Bundled | Yes | `dsh plugin --profile web add github:lilinshuei/codeforge-team`, or copy to `~/.dsh/skills/codeforge-team` | DSH plugin adapter, Skill and `team.yaml` definitions |
| **Qoder** | Bundled | Yes | Copy the repo to `~/.qoder-cn/skills/codeforge-team`, or open the repo as the workspace | Skill + Agent tool; local runtime commands run from the repo root |
| **WorkBuddy** | Bundled adapter | Yes | Set `CODEFORGE_WORKBUDDY_SRC`, then run `node tools/build.mjs` | Native team package; client import smoke test is still pending |
| **Claude Code** | Bundled adapter | Yes | Build/copy `.claude/agents/*.md` and `CLAUDE.md` | Uses Task subagents |
| **Codex CLI** | Bundled adapter | Yes | Build/copy `.codex/agents/*.toml` and `AGENTS.md` | Native subagents |
| **ZCode** | Manual native | Yes | Import the Markdown agent files, or load `AGENTS.md` | No one-click adapter shipped in this repo |
| **OpenCode** | Manual native | Yes | `AGENTS.md` + `.opencode/agents/*.md` | No one-click adapter shipped in this repo |
| **Kimi Code** | Manual native | Yes | `AGENTS.md` + custom Markdown agents | No one-click adapter shipped in this repo |
| **Kiro** | Manual native | Yes | `AGENTS.md` / steering + custom agents | No one-click adapter shipped in this repo |
| **Google Antigravity** | Manual native | Yes | `AGENTS.md` / `GEMINI.md` + `.agents/agents/*.md` | No one-click adapter shipped in this repo |
| **Grok Build** | Manual native | Yes | `AGENTS.md` / `CLAUDE.md` + subagents | Third-party verified; no one-click adapter shipped |
| **MiniMax Code** | Manual native | Yes | Load the Skill / Agent Team definitions | MiniMax Coding Plan is a model plan, not a host; use it through MiniMax Code or a compatible client |
| **Gemini CLI** | Instruction-only | Not guaranteed | Use `GEMINI.md` or feed it `SKILL.md` | Falls back to role-play unless your version exposes subagents |
| **Grok chat / Doubao / generic chat** | Prompt-only | No | Paste `SKILL.md`, the protocol and the role files you need | No tool execution or real parallelism |
| **Any Markdown-capable model** | Prompt-only | No | Single-model role-play | Stages, gates and evidence requirements still apply |

## What "supported" means here

- **Bundled** means the repo contains an adapter or install path. It does not mean every host version has been tested end to end.
- **Manual native** means the host has custom agents or subagents, but CodeForge does not ship a tested one-click adapter for it yet.
- **Instruction-only / prompt-only** still preserves the organization, task cards, stage gates and evidence contract, but the model performs the roles sequentially.
- No mode guarantees 40 concurrent agents. Concurrency is always bounded by the host, account and model limits.

## Runtime status

The local runtime tools are a **technical skeleton**, not a production orchestrator:

- `runtime_ready=0`.
- Pilot evidence is synthetic or locally generated; it is not real LLM multi-agent business delivery.
- The sandbox is a policy/allowlist layer, not OS-level isolation.
- Host usage stays `unavailable` / `null` when the host does not provide it; CodeForge does not estimate it as fact.

## Building adapters

```bash
node tools/build.mjs
```

The WorkBuddy adapter additionally requires a WorkBuddy source package:

```bash
export CODEFORGE_WORKBUDDY_SRC=/path/to/workbuddy-package
node tools/build.mjs
```

`tools/build.mjs` is a maintainer build path and currently expects the historical `dist/` archives. Prebuilt adapter archives are not included in this source release. The Skill and runtime source work without those archives; use them directly if you do not need to reproduce release zips.

## Official references

- [Codex subagents](https://developers.openai.com/codex/agent-configuration/subagents)
- [Claude Code subagents](https://docs.anthropic.com/en/docs/claude-code/sub-agents)
- [OpenCode agents](https://opencode.ai/docs/agents/)
- [Kimi Code](https://github.com/MoonshotAI/kimi-code)
- [Kiro steering](https://kiro.dev/docs/steering/) and [custom agents](https://kiro.dev/docs/cli/setup/)
- [Google Antigravity subagents](https://antigravity.google/docs/subagents/) and [rules](https://antigravity.google/docs/rules/)
- [MiniMax Code](https://agent.minimax.io/docs/code/welcome)
