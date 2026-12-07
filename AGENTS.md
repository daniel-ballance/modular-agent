# Modular Agent

Work on the branch in your checkout, not `main`.

## Domain rules

- **Two languages in lockstep ([ADR 0037](docs/adr/0037-two-languages.md)).** `rust/` and `typescript/` are one SDK and one `ma`. Apply behavior and API changes to both languages in the same change, or track the remaining language in a GitHub issue with its `lang:` label.
- **Fix the lowest layer first ([ADR 0024](docs/adr/0024-five-layers.md)).** Layers: 1) `docs/` & `conformance/`, 2) `docs/sdk/` & `conformance/sdk/`, 3) `rust/` & `typescript/` SDKs, 4) `docs/reference/` & `ma`, 5) `demos/`. Do not work around a lower layer from above it.
- **No backward compatibility before 1.0.** Replace internal rules, fields, and APIs outright without aliases or fallbacks. Preserve interoperability with outside protocols (ACP, AG-UI, OpenTelemetry, model APIs).
- **Specification & vocabulary.** Use [GLOSSARY.md](GLOSSARY.md) terms. State in `docs/` only what every build guarantees on every path.

## Checks

`scripts/check.sh [--quick] [--serial] [rust|typescript|docs]` is the local gate (there is no hosted CI). Run `node scripts/docs-review.mjs` when reviewing Markdown changes, and `node scripts/ma-meta-analysis.mjs` to audit local `ma` sessions.
