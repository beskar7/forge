# 0002: Frontend stack: Angular 20 LTS, Node 24, Vitest

- Status: Accepted
- Date: 2026-12-11

## Context

The mandate requires Angular 20 with standalone components, signals, Material 3 and TypeScript 5.9, consistent with the KubeSwift UI reference (Angular 20.3.35, Material 20.2.14, Vitest 3.2). Angular 22 is the current major; Angular 20 is in long-term support (20.3.x receives security patches). The reference builds on Node 26, but Angular 20's supported Node range is `^20.19 || ^22.12 || ^24`.

## Decision

- Angular 20.3 (LTS), Angular Material and CDK 20.2, TypeScript 5.9, RxJS 7.8, zone.js 0.15 with event coalescing.
- Node 24 LTS for development, CI and the frontend image build stage. Node 26 is outside Angular 20's supported range.
- `@angular/build:application` (esbuild). `inlineCritical: false` so the built `index.html` contains no inline event handlers that a strict CSP would block.
- Unit tests: `@angular/build:unit-test` with the Vitest runner and jsdom.
- End-to-end: Playwright (Chromium, Firefox, WebKit).
- YAML editor: a plain text area whose text the `yaml` library parses, with a line diff for the review (amended 2026-12-13: CodeMirror 6 was planned and never added). Monaco is not used: it needs web workers and `unsafe-eval`-adjacent CSP allowances and adds several MB.
- Terminal: `@xterm/xterm` is not a dependency until a real console backend exists (ADR-0008).
- No global state library: signal-based services per feature.

## Consequences

- Angular 20's long-term support ended on 2026-11-28 (the earlier date in this ADR, 2027-05, was wrong). Upgrading to a supported major blocks a release candidate (risk R-09) and needs its own ADR.
