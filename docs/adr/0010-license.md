# 0010: License: Apache-2.0

- Status: Accepted (by the maintainer, 2026-12-13)
- Date: 2026-12-11, accepted 2026-12-13

## Context

The Forge repository was empty. Beskar7 and its design system are Apache-2.0. KubeSwift UI, used as an architectural reference, is AGPL-3.0.

## Decision

- Forge is Apache-2.0, matching the Beskar7 ecosystem. The `LICENSE` file at the root holds the license text and covers the whole repository. Most Go sources, the protobuf definitions and the TypeScript generated from them also carry an Apache-2.0 header; the other frontend, browser test and script files do not, which Apache-2.0 does not require.
- No KubeSwift UI source code, styles, components or protobuf definitions are copied. Forge components are implemented independently.
- Dependencies must use licenses compatible with Apache-2.0 distribution.
  - CI's Trivy scan (job `trivy-fs`, `trivy.yaml`) fails on AGPL, GPL and SSPL licenses among the production npm packages, the ones in the frontend bundle. Trivy does not see the licenses of Go modules.
  - For those, `make gateway-licenses` (in CI's `gateway` job, amended 2026-12-13) runs `go-licenses` on the gateway binary and fails on any license outside Apache-2.0, BSD-2-Clause, BSD-3-Clause, MIT and ISC (`GO_ALLOWED_LICENSES` in the Makefile). Forge's own packages are left out; the root `LICENSE` covers them.
  - On 2026-12-13 the licenses of the Go modules linked into the gateway were checked by hand: 43 modules, all Apache-2.0, BSD-3-Clause, MIT or ISC. The 21 production npm packages were all MIT, Apache-2.0, ISC, BSD or 0BSD.
  - Widening either list is a decision for this ADR, not a change to make in passing.
