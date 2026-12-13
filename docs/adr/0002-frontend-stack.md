# 0002: Frontend stack: Angular 22, Node 24, Vitest

- Status: Accepted
- Date: 2026-12-11, amended 2026-12-13 (Angular 20 to 22)

## Context

The mandate requires Angular 20 with standalone components, signals, Material 3 and TypeScript 5.9, consistent with the KubeSwift UI reference (Angular 20.3.35, Material 20.2.14, Vitest 3.2). Angular 22 is the current major; Angular 20 was then thought to be in long-term support (see the amendment below). The reference builds on Node 26, but Angular 20's supported Node range is `^20.19 || ^22.12 || ^24`.

Amendment of 2026-12-13: Angular 20's long-term support ended on 2026-11-28, so it no longer receives security fixes (risk R-09). The maintainer chose Angular 22 (supported until 2028-06) over Angular 21 (until 2027-06), to get the longest support window from one upgrade.

## Decision

- Angular 22.3, Angular Material and CDK 22.3, TypeScript 6.0, RxJS 7.8, zone.js 0.15 with event coalescing. Every component declares `OnPush` (Angular 22's default) and lint refuses any other strategy.
- Node 24 LTS (24.15 or later, Angular 22's floor) for development, CI and the frontend image build stage.
- Icons: `@lucide/angular` (ISC), which replaced the deprecated `lucide-angular` because that package does not accept Angular 22.
- Lint: `angular-eslint` 22 and `typescript-eslint` 8.75.
- `@angular/build:application` (esbuild). `inlineCritical: false` so the built `index.html` contains no inline event handlers that a strict CSP would block.
- Unit tests: `@angular/build:unit-test` with the Vitest 4 runner and jsdom.
- End-to-end: Playwright (Chromium, Firefox, WebKit).
- YAML editor: a plain text area whose text the `yaml` library parses, with a line diff for the review (amended 2026-12-13: CodeMirror 6 was planned and never added). Monaco is not used: it needs web workers and `unsafe-eval`-adjacent CSP allowances and adds several MB.
- Terminal: `@xterm/xterm` is not a dependency until a real console backend exists (ADR-0008).
- No global state library: signal-based services per feature.

## Consequences

- Angular 20's long-term support ended on 2026-11-28 (the earlier date in this ADR, 2027-05, was wrong). Milestone M10 moved to Angular 22 through 21, one major at a time, with the full unit, browser and accessibility suites run at the end.
- Angular 22 is supported until 2028-06 ([Angular releases](https://angular.dev/reference/releases)). Plan the next major upgrade before then.
- The update's migrations were reviewed rather than kept as generated: the two optional-chaining wrappers became plain guarded expressions, and the template diagnostics it turned off stay on.
