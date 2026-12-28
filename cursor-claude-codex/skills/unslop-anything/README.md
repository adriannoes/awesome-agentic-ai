# erkamyaman/unslop-anything (vendored)

**Source:** [erkamyaman/unslop-anything](https://github.com/erkamyaman/unslop-anything)
**License:** MIT — see [LICENSE](./LICENSE)
**Vendored:** 2026-12-16 — the `skills/unslop-anything/` package @ commit `645fc98`. Excluded: the npm CLI, plugin wrappers, research study, docs site, and tests. The detector scripts that the skill calls are included.

## What it is

An agent skill that reviews and fixes UI that looks generated, on mobile and on the web. Modes: `review` (score out of 24, no edits), `treat`, `style`, `scan`, `chart`, and `follow-up`. The detector in [scripts/detect.js](./scripts/detect.js) is 57 rules, no model and no network. Findings cite a file and a line.

This is interface code. The vendored pstack skill named `unslop` rewrites prose.

## Layout

| Path | Contents |
|------|----------|
| [SKILL.md](./SKILL.md) | Review, treat, and style procedure |
| [reference/](./reference/) | Stacks, styles, tells, treatment, report shape |
| [scripts/](./scripts/) | Detector, DOM probe, record, hook |
| [agents/openai.yaml](./agents/openai.yaml) | OpenAI agent wrapper |
| [LICENSE](./LICENSE) | MIT license |

## Install in this hub

```bash
npx skills add erkamyaman/unslop-anything
```

Or copy this folder into `~/.agents/skills/unslop-anything` (Cursor) or `~/.claude/skills/unslop-anything`. Then: `/unslop-anything review my app`.

## Pairs with

[impeccable](../impeccable/) and [taste-skills](../taste-skills/) cover anti-slop frontend taste. This skill adds native mobile stacks and a code detector.

## Refresh

Pin a commit. Copy `skills/unslop-anything/` only. Do not copy `cli/`, `research/`, `docs/`, or plugin manifests. Restore this hub README after `rsync`.

```bash
UPSTREAM=/tmp/unslop-anything-upstream
DEST=cursor-claude-codex/skills/unslop-anything
git clone --depth 1 https://github.com/erkamyaman/unslop-anything.git "$UPSTREAM"
rsync -a --delete --exclude 'README.md' "$UPSTREAM/skills/unslop-anything/" "$DEST/"
cp "$UPSTREAM/LICENSE" "$DEST/LICENSE"
# restore this README.md from git if overwritten
```

## Attribution

Vendored from [erkamyaman/unslop-anything](https://github.com/erkamyaman/unslop-anything) (MIT). The MIT LICENSE is preserved verbatim.

Full catalog entry: [cursor-claude-codex/references/upstream-repos-catalog.md](../../references/upstream-repos-catalog.md#erkamyamanunslop-anything).
