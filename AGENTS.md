# AGENTS.md

Orientation for a coding agent opened on **awesome-agentic-ai**.

This repository is a **knowledge hub**, not an application. People connect an agent here to apply vendored skills and to study papers, textbooks, notebooks, and reports. There is no app to boot, no package to install for the hub itself, and no test suite for the PDFs.

## Start here

| Need | Open |
|------|------|
| Human map and persona paths | [README.md](README.md) · [docs/paths/](docs/paths/) |
| Verified counts | [docs/stats.md](docs/stats.md) |
| Skill index | [cursor-claude-codex/skills/README.md](cursor-claude-codex/skills/README.md) |
| Paper catalog | [papers/README.md](papers/README.md) |
| How to add content | [CONTRIBUTING.md](CONTRIBUTING.md) |

If a number in prose disagrees with the tree, recount from the tree (for example `find cursor-claude-codex/skills -name SKILL.md | wc -l`) and update [docs/stats.md](docs/stats.md) plus [README.md](README.md).

**Counts:** [docs/stats.md](docs/stats.md) is the verified list. This file repeats only the pair agents mix up: **412** skills for Cursor, Claude, and Codex, and **5,380** OpenClaw skills in the index snapshot.

## Use a skill

Skills live under [cursor-claude-codex/skills/](cursor-claude-codex/skills/). Each capability is a folder with a `SKILL.md`.

1. Find the skill in the [skills index](cursor-claude-codex/skills/README.md), or search for `SKILL.md`.
2. **Read that `SKILL.md` in full** before acting on the user's task. The `description` in the frontmatter says when it applies.
3. Follow that file. Do not substitute a summary from the index.
4. A nested `AGENTS.md` or `CLAUDE.md` inside a skill package applies **only to that package**. This file governs the hub.
5. Do not edit a vendored skill unless the user asked to refresh, fix, or adapt that skill. Keep upstream attribution and license notes.
6. Upstream pins and vendoring sources: [cursor-claude-codex/references/upstream-repos-catalog.md](cursor-claude-codex/references/upstream-repos-catalog.md).

When this repo is the workspace, the skill files are already on disk. Read them from `cursor-claude-codex/skills/`. Copy or symlink into another project's `.cursor/skills/`, `~/.claude/skills/`, or `~/.agents/skills/` only when the user wants those skills in a **different** project. Platform notes: [cursor-claude-codex/README.md](cursor-claude-codex/README.md).

Related, not skills: slash commands in [cursor-claude-codex/commands/](cursor-claude-codex/commands/), stack rules in [cursor-claude-codex/coding/](cursor-claude-codex/coding/), patterns in [cursor-claude-codex/references/agentic-patterns.md](cursor-claude-codex/references/agentic-patterns.md).

## Study the materials

Match the request to a folder. Prefer the local file over a web summary when a PDF or notebook is in the tree.

| Intent | Start |
|--------|--------|
| Research papers (theme folders are on that page) | [papers/README.md](papers/README.md) |
| Open models, open-source AI, Nathan Lambert's reading list | [papers/open-models/](papers/open-models/) |
| Frontier model reports (Kimi, DeepSeek, LLaMA) | [papers/models-and-training/](papers/models-and-training/) |
| Agents, harnesses, skills, evals of code | [papers/agents-and-engineering/](papers/agents-and-engineering/) |
| Textbooks | [learning/README.md](learning/README.md) |
| Notebooks (from-scratch LLMs, alignment, Karpathy) | [research/README.md](research/README.md) |
| Annotated paper implementations (PyTorch, link-only) | [research/labml-annotated-papers/](research/labml-annotated-papers/) |
| Tech OA / interview questions (link-only) | [research/tech-oa-interview-questions/](research/tech-oa-interview-questions/) |
| Industry reports | [reports/README.md](reports/README.md) |
| System-prompt snapshots | [prompt-engineering/README.md](prompt-engineering/README.md) |
| Evals | [cursor-claude-codex/references/awesome-evals/](cursor-claude-codex/references/awesome-evals/) |
| Projects to watch (links only) | [nice-projects/README.md](nice-projects/README.md) |
| External awesome lists | [docs/ecosystem.md](docs/ecosystem.md) |
| OpenClaw agents and skill index (separate catalog) | [openclaw/README.md](openclaw/README.md) |
| n8n workflows | [n8n-templates/](n8n-templates/) |

When you summarize a paper, name the local PDF path and the arXiv id from [papers/README.md](papers/README.md). Do not paste long excerpts from textbooks or papers.

## Change the hub

- Write docs, READMEs, and changelog entries in **English**.
- Commit only when the user asks. Use [Conventional Commits](https://www.conventionalcommits.org/). One functional change per commit.
- After adding a paper, skill, or catalog entry, update the README of that area, [docs/stats.md](docs/stats.md) (`Last verified` date), the headline counts in [README.md](README.md), and [CHANGELOG.md](CHANGELOG.md) under `[Unreleased]`.
- Update the two skill totals in this file when **412** or **5,380** changes. Update the scale line in [docs/about.md](docs/about.md) when a headline count changes.
- **Update these only when the entry belongs there:**
  1. [cursor-claude-codex/references/upstream-repos-catalog.md](cursor-claude-codex/references/upstream-repos-catalog.md) when it is an upstream repo: summary table row and a `##` section (install, license, fit, overlaps).
  2. [nice-projects/README.md](nice-projects/README.md) when it is a project to watch: bullet in the right section and the intro project count.
  3. [docs/ecosystem.md](docs/ecosystem.md) when it is an external list or community index, or when a themed subsection on that page is the right home (design, security, languages).
  4. [docs/paths/](docs/paths/) when the entry matches a PM, designer, developer, or learner workflow.
- Do not append repository names to the blurb in [cursor-claude-codex/references/README.md](cursor-claude-codex/references/README.md). The catalog file is the list.
- Do not put the nice-projects total on [cursor-claude-codex/README.md](cursor-claude-codex/README.md).
- Do not commit secrets, tokens, or credentials.
- A new GitHub release is for a significant content batch (new theme, or on the order of 10–15 papers), not for a typo. Versioning and release steps are described in [CHANGELOG.md](CHANGELOG.md) and the release notes of prior tags (`v1.x.x`).

## Do not

- Treat [nice-projects/](nice-projects/) or [docs/ecosystem.md](docs/ecosystem.md) as code that lives in this clone.
- Restyle or “clean up” third-party `SKILL.md` trees (OpenClaw index, cybersecurity skills, notebooks) unless that was the task.
- Invent counts, star counts, or arXiv ids.
- Confuse the **412** Cursor / Claude / Codex skills with the **5,380** OpenClaw skills. They are different catalogs.
