# AI Agent Guidance for SecureCI

**SecureCI** (`@secureci/cli`, command `secureci`) validates GitHub Actions workflows, checks them against pipeline standards, and runs them locally without pushing to remote.

## Quick Start

**Technology Stack:** TypeScript, Node.js 20+, npm, Vitest, ESLint, Prettier

**Essential Commands:**

```bash
npm run build    # Compile TypeScript
npm test         # Run tests (Vitest)
npm run lint     # Check code style (ESLint)
npm run format   # Format code (Prettier)
```

**Before committing:**

```bash
npm run lint && npm run format && npm test && npm run build
```

## Documentation

This file is the **single source of truth** for agents. Deeper guidance is split
into focused files (read the one relevant to your task):

- **[DOMAIN_CONCEPTS.md](.github/agents/DOMAIN_CONCEPTS.md)** - GitHub Actions concepts (workflows, actions, jobs, steps)
- **[WORKFLOW.md](.github/agents/WORKFLOW.md)** - Development workflow and common tasks
- **[TESTING.md](.github/agents/TESTING.md)** - Testing strategy and patterns
- **[CODE_STYLE.md](.github/agents/CODE_STYLE.md)** - Code conventions and style guide
- **[ARCHITECTURE.md](.github/agents/ARCHITECTURE.md)** - System architecture and design patterns
- **[CONTRIBUTING.md](CONTRIBUTING.md)** - Contribution process and PR conventions (humans and agents)
- **[DOCS.md](DOCS.md)** - End-user CLI reference (commands, flags, behavior)

## Agent entry points

Different tools auto-load different files; each thin file redirects here so the
guidance stays in one place:

- **Claude Code** → [CLAUDE.md](CLAUDE.md)
- **GitHub Copilot** → [.github/copilot-instructions.md](.github/copilot-instructions.md)
- **Augment** and other `AGENTS.md`-aware tools → this file

## Agent-Specific Context

### GitHub Copilot

Use TypeScript type annotations for better suggestions.

### Claude Code

Follow TDD: write tests first, then implementation.

### Augment

Respect minimal dependencies philosophy - avoid adding new packages unless necessary.

## Keep docs and the website in step with the CLI

Any change to the CLI's behavior, flags, config keys, output or limitations
must be reflected in the docs **and** on the website, in the same piece of work:

- **This repo, same PR:** [DOCS.md](DOCS.md) (the reference), and
  [README.md](README.md) when it's headline-level (overview, limitations,
  install). Internal design changes go in the relevant `.github/agents/*` doc.
- **Mark the release:** new or changed behavior gets "(since vX.Y.Z)" for the
  release it ships in; old behavior it replaces is "up to vP.Q.R", the release
  before it (e.g. "(since v1.2.0; up to v1.1.0 they were only noted)"). DOCS.md
  is the source of truth for these markers.
- **[secure-ci/website](https://github.com/secure-ci/website), a companion PR:**
  `docs.html` (generated from this repo's README.md and DOCS.md, so mirror the
  same wording and markers), `llms.txt`, and any page that describes the
  changed behavior (e.g. `compare/`, `index.html`, `compliance.html`; bump
  `sitemap.xml` `lastmod` for pages you change).
- **Link the two PRs** to each other. A CLI PR isn't done while the site still
  describes the old behavior.

## What belongs in the CLI, and what in the App

The CLI is open source; the [SecureCI GitHub App](https://secure-ci.dev) is
the commercial, managed service. Keep the line between them clear:

- **The CLI checks one repository, run by one person or one CI job, once.**
  Checks, fixes (`pin`, `update`, `inventory --update-lock`) and output for a
  single repository belong here.
- **Anything that needs state, a schedule, several users or evidence belongs
  in the App** (private, secure-ci/gh-app): scheduled and push-triggered scans
  across an organisation, drift history, alerts, roles and audit logs,
  evidence packs, check runs and fix pull requests opened for you. Don't
  build these into the CLI.
- **`secureci org scan` is frozen.** It gets fixes, but no new features. It
  points to the App for ongoing monitoring.
- **New checks can be App-only.** Most checks still land here, but a check
  that only makes sense across many repositories or over time may live in
  the App's own code instead. Decide that with the maintainer before
  building it.
- **Point to the App where the CLI stops**, in one line of text output,
  never in JSON or SARIF output and never as a prompt: today after `org scan`
  and when `inventory --check` finds drift. The CLI never contacts the App
  unless you run `secureci upload`.

## Wording: governance policy

User-facing text (README, DOCS.md, help, output, the website and the
SecureCI GitHub App) calls the `--contract` file a **governance policy**:
how an organization enforces one pipeline standard on every repository.
Where it lives is the **governance repo**; what it finds are **policy
violations**. Never "pipeline contract". Code, the `--contract` flag, the
Action's `contract` input, YAML keys and the SARIF rule
`secureci/contract` keep the name `contract`.

## Non-negotiables for any agent

- **TDD:** write the failing test first, then the implementation. Don't add code
  paths no test exercises.
- **Security tool:** never weaken container isolation, secret masking, or the
  explicit host-mode opt-in. Match GitHub runner behavior where the CLI emulates it.
- **Minimal dependencies** and **small, focused changes** — stay within the scope
  you were asked for.
- **Report real results** of the pre-commit gate; don't claim green when it isn't.
- **Docs and website in step:** every CLI change updates DOCS.md/README.md here
  and the website in a linked secure-ci/website PR (see above).
- **CLI and App boundary:** one repository, one run here; state, schedules,
  teams and evidence in the App (see above).
