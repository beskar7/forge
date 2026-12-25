# Testing

| Layer | Tooling | Location | Command |
|---|---|---|---|
| Gateway unit | `go test -race` | `gateway/internal/**/*_test.go` | `make gateway-test` |
| Settings reference | `go test`: every chart value, gateway flag and variable is in `docs/operations/settings.md`, with its default | `gateway/cmd/forge-gateway/settings_test.go` | `make gateway-test` |
| Gateway integration | envtest (real kube-apiserver and etcd) | `gateway/test/integration` | `make gateway-integration` |
| Frontend unit | Vitest via `@angular/build:unit-test` | `frontend/src/**/*.spec.ts` | `make frontend-test` |
| Browser | Playwright and axe (Chromium, Firefox, WebKit) | `test/browser` | `make browser-test` |
| Sign-in end to end | kind, Keycloak, the Helm chart | `test/e2e`, `gateway/test/e2e` | `make e2e-oidc` |
| Install, upgrade, rollback, uninstall | kind without internet access, the Helm chart | `scripts/e2e-install.sh`, `test/e2e/install` | `make e2e-install` |
| Dependency licenses | Trivy (production npm packages), `go-licenses` (Go modules in the gateway) | `trivy.yaml`, `Makefile` | `make gateway-licenses`; Trivy runs in CI only |
| Known vulnerabilities | `govulncheck`, `npm audit`, Trivy (repository and images) | `.github/workflows/ci.yml` on every change, `scan.yml` daily | `make gateway-vuln`; the rest runs in CI only |
| Reproducible build | Two clean builds of the committed tree compared byte for byte, and with the images | `scripts/check-reproducible.sh` | `make reproducible-check` |
| Lab validation | Manual and scripted runs against the lab | `docs/validation.md` (sanitized results) | see validation guide |

Known flake, tolerated and logged: in the performance test "clients that do not read their streams cannot fill the memory", the proxies in front of the gateway in the browser test stack (the TLS edge and nginx) have now and then dropped one of 480 streams, or answered one request with neither 200 nor 429. The cause is not known; nginx running out of connections was ruled out. The test allows at most five such streams, logs them, and the test script prints nginx's alert and critical lines. The gateway's limit itself is strict and unit-tested.

Security behaviour (identity mapping, CSRF, origin checks, protected paths, redaction) must keep regression tests for every finding.

## Daily vulnerability scan

The workflow `scan` runs every day at 05:23 UTC, and by hand from the Actions tab. It looks for vulnerabilities that became known since the last change, in the dependencies on `main` and in the published images of the latest release. It opens no issue: the failed run is the report, and GitHub sends the notification for a scheduled run to whoever last changed its schedule, if their settings ask for it.

- **`dependencies` fails:** update the dependency in a pull request. CI fails there too until it is fixed.
- **`images of the latest release` fails:** a published version is never rebuilt, so fix it on `main` and publish a patch release. For Alpine packages in the frontend image, building again is usually enough, because the build installs the updates of that day. For the gateway image, update the Go version or the digest of the base image. `dependencies` can pass while the image needs this: it does not scan images, and it reports a flaw in Go's standard library only if the gateway reaches it.

GitHub turns the schedule off after 60 days without activity in a public repository; turn it on again in the Actions tab. Notifications then go to whoever did that.

## Browser tests

`make browser-test` needs Docker, Go and Node. It starts, on loopback ports 28453 to 28457:

- a real API server (envtest) with the Beskar7 CRDs, the chart's RBAC roles and the objects in `test/browser/seed`. No controller runs; tests change status themselves where a controller would.
- the gateway binary with local accounts, under the chart's ServiceAccount.
- the production frontend image, so its Content-Security-Policy applies, behind a TLS edge.

Playwright runs in its own pinned container. Arguments go through `ARGS`:

```bash
make browser-test ARGS="--project=firefox -g 'deletes a host'"
```

`FORGE_BROWSER_SERVE=1 make browser-test` starts the same stack and waits, for a look in your own browser. After a run, `test/browser/playwright-report` holds screenshots of every page and tab in both themes and three sizes; look through them after a layout change, since no test judges alignment. Traces of failed tests hold throwaway passwords and are not kept in CI.

Every test also fails on an exception, a blocked resource or an unexpected error in the browser console. Pages fail on any WCAG 2.2 A or AA violation axe finds and on sideways scrolling. axe finds only part of what WCAG asks for, so this is not a conformance claim.

Not covered: kinds the test API server does not serve (control planes, ClusterClass), metrics, and anything a controller or a BMC does.

`make performance-test` starts the same stack with a large inventory and
measures pages, bursts of changes and many users at once; see
[performance](../performance.md). It takes about three minutes.

## Install test

`make e2e-install` needs Docker, kind, kubectl, helm, flock and Python with
PyYAML. It saves the images and the charts of an earlier commit and of the
working tree as files, pushes them to an image mirror and cuts the kind node
off from everything else. It then installs the earlier version with local
accounts, upgrades it, tries an upgrade whose images are missing, rolls back
twice, upgrades again with the release's own values and uninstalls, which must
leave the cluster as it was. After each step it signs in, reads a host and
waits for a live change. Meanwhile other requests go on, and every page and
answer has to arrive. `FORGE_PREVIOUS` picks another commit to start from.

The test does not check that the frontend opens a new connection to the gateway
for every request, as it must while two gateways answer. CI checks that on the
frontend image with `scripts/check-frontend-proxy.sh <image>`, which needs only
Docker.

Not covered: an ingress, a registry with TLS or credentials, more than one node.
