# Contributing

## How work moves through the layers

The repository has five layers ([ADR 0024](docs/adr/0024-five-layers.md)): 1) specification (`docs/`, `conformance/`), 2) SDK specification (`docs/sdk/`, `conformance/sdk/`), 3) Rust and TypeScript SDKs (`rust/`, `typescript/`), 4) reference implementations (`docs/reference/`, `ma`), and 5) `demos/`.

Fix the lowest affected layer first. Keep Rust and TypeScript in lockstep ([ADR 0037](docs/adr/0037-two-languages.md)). Do not keep backward-compatibility aliases or fallbacks for internal APIs before 1.0; keep external protocol interoperability (ACP, AG-UI, OpenTelemetry, model APIs). Track open work in GitHub issues, never in TODO comments or untracked gap headings.

## Checking a change

Run `scripts/check.sh [--quick] [--serial] [rust|typescript|docs]` locally before pushing (there is no hosted CI). See `scripts/check.sh --help`. Run `node scripts/docs-review.mjs` on committed heads when reviewing Markdown changes.

## Evaluating ma on real work

Install local `ma` from the permanent `main` checkout (`rust/scripts/install.sh` or `npm link --workspace @modular-agent/ma` in `typescript/`). Export OTLP traces to local Phoenix (`scripts/phoenix.sh start`) and run `node scripts/ma-meta-analysis.mjs` read-only to audit session histories and spans.
