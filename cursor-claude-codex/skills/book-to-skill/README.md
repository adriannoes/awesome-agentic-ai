# virgiliojr94/book-to-skill (vendored)

**Source:** [virgiliojr94/book-to-skill](https://github.com/virgiliojr94/book-to-skill)

**License:** MIT — see [LICENSE.md](./LICENSE.md).

**Vendored:** 2026-11-14 — runtime skill package @ `e7bb659d3261491c8b28793dcb9102fa64a46c22` (project **v1.4.0**): root `SKILL.md`, `scripts/extract.py`, `book_to_skill/` Python package, `tools/`, `pyproject.toml` (~364 KB). Omitted: `tests/`, `docs/` site, `evals/`, CI, MkDocs assets.

**Site:** [book-to-skill.readthedocs.io](https://book-to-skill.readthedocs.io) (from upstream `docs/`).

## What it is

Converts technical **books and documents** (PDF, EPUB, DOCX, HTML, Markdown, RTF, MOBI/AZW with Calibre) into structured, on-demand **Agent Skills** — frameworks, decision rules, techniques, anti-patterns, and per-chapter references (not book-report summaries). Target hosts: Cursor, Claude Code, Codex, Copilot CLI, Amp, OpenCode, OpenClaw, Hermes.

## Layout

| Path | Contents |
|------|----------|
| [SKILL.md](./SKILL.md) | Full conversion workflow (analyze, generate, update/fold-in) |
| [scripts/extract.py](./scripts/extract.py) | Document text extraction entrypoint |
| [book_to_skill/](./book_to_skill/) | Parsers, CLI, dependency checks |
| [tools/](./tools/) | `scan_generated_skill.py`, eval helpers |
| [pyproject.toml](./pyproject.toml) | Optional pip install / dependency groups |

## Install in this hub

1. Open this workspace and point the agent at [SKILL.md](./SKILL.md).
2. Install format extras as needed (see upstream [install](https://github.com/virgiliojr94/book-to-skill/blob/main/docs/install.md)):

```bash
pip install -e cursor-claude-codex/skills/book-to-skill[pdf,epub,docx,html,rtf]
# or minimal: pip install -e cursor-claude-codex/skills/book-to-skill
```

Upstream one-liner (updates all hosts):

```bash
npx skills add virgiliojr94/book-to-skill
```

Symlink into `~/.agents/skills/book-to-skill`, `~/.claude/skills/book-to-skill`, or `.cursor/skills/book-to-skill`.

Example prompt: `Use book-to-skill to convert ./learning/Some-Textbook.pdf into a study skill named systems-design.`

## Pairs with

- [writing-skills/](../writing-skills/) · [obra/superpowers](../writing-skills/) — how to author skills by hand
- [autoresearch/](../autoresearch/) — eval/optimize generated skills after first draft
- [plain-writing/](../plain-writing/) — prose cleanup in generated chapter files
- Hub [learning/](../../learning/) · [research/](../../research/) — source PDFs/textbooks to convert

## Refresh

```bash
UPSTREAM=/tmp/book-to-skill-upstream
DEST=cursor-claude-codex/skills/book-to-skill
git clone --depth 1 https://github.com/virgiliojr94/book-to-skill.git "$UPSTREAM"
rsync -a "$UPSTREAM/SKILL.md" "$UPSTREAM/pyproject.toml" "$DEST/"
rsync -a --delete "$UPSTREAM/scripts/" "$DEST/scripts/"
rsync -a --delete "$UPSTREAM/book_to_skill/" "$DEST/book_to_skill/"
rsync -a --delete "$UPSTREAM/tools/" "$DEST/tools/"
cp "$UPSTREAM/LICENSE.md" "$DEST/LICENSE.md"
# Preserve hub README.md
```

## Security

Runs local Python extraction on user-supplied paths; optional Calibre/docling dependencies. Do not commit generated skills that contain licensed book text you cannot redistribute. See upstream [SECURITY-NOTICE.md](https://github.com/virgiliojr94/book-to-skill/blob/main/SECURITY-NOTICE.md).

Vendored from [virgiliojr94/book-to-skill](https://github.com/virgiliojr94/book-to-skill) (MIT). Catalog: [upstream-repos-catalog.md](../../references/upstream-repos-catalog.md#virgiliojr94book-to-skill).