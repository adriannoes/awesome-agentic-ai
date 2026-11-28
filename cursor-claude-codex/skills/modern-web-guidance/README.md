# Google Chrome Modern Web Guidance (vendored)

**Authoring / source:** [GoogleChrome/modern-web-guidance-src](https://github.com/GoogleChrome/modern-web-guidance-src) — calibrate, evaluate, and ship web platform guidance (Chrome, Edge, Firefox, MDN stewardship).

**Distribution:** [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) (`skills/` + npm `modern-web-guidance`).

**License:** Apache-2.0 — see [LICENSE](./LICENSE).

**Vendored:** 2026-11-14 — `skills/modern-web-guidance/` from [modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) @ `4dd968349e54ca45a05dd5c818fb035c9054b022` (authoring tip @ `5e5cd33a7738f21281e3027732bcbd58cfa82bf1` on **-src**). Skill pin in `SKILL.md`: `2026_11_09-5bcc021b`. **~210** files: `SKILL.md` + bundled `guides/` corpus (~2.3 MB). Omitted: npm CLI package, plugin manifests, eval dashboards, repo `assets/`.

**Docs:** [Modern Web Guidance on developer.chrome.com](https://developer.chrome.com/docs/modern-web-guidance)

## What it is

Token-efficient, expert-curated **modern web platform** playbooks (~250 features) for coding agents. The skill mandates **search → retrieve** via the CLI before HTML/CSS/client-side JS work so agents avoid legacy patterns (modals, view transitions, container queries, CWV, forms/a11y, Baseline fallbacks, etc.).

## Layout

| Path | Contents |
|------|----------|
| [SKILL.md](./SKILL.md) | Workflow: `search`, `retrieve`, optional `legacy-scan`, Baseline policy, disclosure section |
| [guides/](./guides/) | Full guide markdown the CLI serves (offline reference when CLI output is truncated) |

## Install in this hub

Agents in this workspace can read `SKILL.md` and local `guides/` directly. For the live CLI (recommended for smallest context):

```bash
npx modern-web-guidance@latest install
```

Try without install:

```bash
npx modern-web-guidance@latest search "light dismiss dialog"
npx modern-web-guidance@latest retrieve "<id>"
```

Copy or symlink this folder into `.cursor/skills/modern-web-guidance`, `~/.claude/skills/modern-web-guidance`, or `~/.agents/skills/modern-web-guidance`.

Example prompt: `Use modern-web-guidance before implementing a responsive data table with dark mode.`

## Pairs with

- [web-design-guidelines/](../web-design-guidelines/) — Vercel Web Interface Guidelines audit (UX compliance)
- [react-best-practices/](../react-best-practices/) · [react-view-transitions/](../react-view-transitions/) — React/Next performance and View Transitions
- [impeccable/](../impeccable/) · [frontend-design/](../frontend-design/) — visual craft vs platform API correctness
- [chrome-extensions/](../chrome-extensions/) — sibling skill from the same upstream distribution repo

## Refresh

```bash
UPSTREAM=/tmp/modern-web-guidance-upstream
DEST=cursor-claude-codex/skills/modern-web-guidance
git clone --depth 1 https://github.com/GoogleChrome/modern-web-guidance.git "$UPSTREAM"
rsync -a --delete "$UPSTREAM/skills/modern-web-guidance/" "$DEST/"
cp "$UPSTREAM/LICENSE" "$DEST/LICENSE"
# Preserve hub README.md
```

Track authoring changes on [modern-web-guidance-src](https://github.com/GoogleChrome/modern-web-guidance-src).

## Security

Markdown-only guides; runtime is `npx modern-web-guidance@latest` (network fetch of npm package). In sandboxed agents, allowlist `npx -y modern-web-guidance@latest *` with network per upstream `SKILL.md`.

Vendored from [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance) (Apache-2.0). Full catalog entry: [upstream-repos-catalog.md](../../references/upstream-repos-catalog.md#googlechromemodern-web-guidance-src).