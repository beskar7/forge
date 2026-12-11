# 0007: Vendoring the Beskar7 design system at a pinned commit

- Status: Accepted
- Date: 2026-12-11

## Context

`@beskar7/design` (Apache-2.0, fonts OFL-1.1) is not published to a registry, its `dist/` is not committed and the Pages tarball is rebuilt from `main`, so neither can be pinned. The package's `styles.css` bundles a Tailwind reset that conflicts with Angular Material.

## Decision

- Vendor the committed, framework-independent files from `beskar7/design` at commit `b7af127d263ef7320ed83d0ee16455ebc6bb1df5` into `frontend/src/styles/vendor/beskar7-design/`: `tokens.css`, `components.css`, the self-hosted Archivo and DM Mono fonts with their OFL texts, the logo SVGs and the `LICENSE`. A `VERSION` file records the source commit.
- `scripts/sync-design.sh <commit>` refreshes the copy; CI verifies the vendored files match the recorded commit.
- Generated token files are never edited. Forge-specific styling lives in `frontend/src/styles/`.
- Material 3 system variables (`--mat-sys-*`) are mapped to Beskar7 tokens in a bridge stylesheet. Light, dark and system themes follow the design system's `data-theme` attribute.
- Icons: Lucide (ISC), as the design system specifies, self-hosted as inline SVG. Material Symbols are not used.

## Consequences

- When `@beskar7/design` is published, switch to an exact version pin and remove the vendored copy.
- The design repository does not mention the name "Beskar7 Forge". The name was set by the maintainer; confirming it against the design naming guidelines is recorded as an open question in the roadmap.
