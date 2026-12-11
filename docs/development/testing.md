# Testing

| Layer | Tooling | Location | Command |
|---|---|---|---|
| Gateway unit | `go test -race` | `gateway/internal/**/*_test.go` | `make gateway-test` |
| Gateway integration | envtest (real kube-apiserver and etcd) | `gateway/test/integration` | planned (M2) |
| Frontend unit | Vitest via `@angular/build:unit-test` | `frontend/src/**/*.spec.ts` | `make frontend-test` |
| End-to-end | Playwright (Chromium, Firefox, WebKit) | `tests/e2e` | planned (M3) |
| Lab validation | Manual and scripted runs against the lab | `docs/validation.md` (sanitized results) | see validation guide |

Security behaviour (identity mapping, CSRF, origin checks, protected paths, redaction) must keep regression tests for every finding.
