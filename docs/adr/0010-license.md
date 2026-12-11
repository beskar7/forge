# 0010: Proposed license: Apache-2.0

- Status: Proposed (maintainer decision)
- Date: 2026-12-11

## Context

The Forge repository was empty. Beskar7 and its design system are Apache-2.0. KubeSwift UI, used as an architectural reference, is AGPL-3.0.

## Decision

- Forge is proposed as Apache-2.0, matching the Beskar7 ecosystem. A `LICENSE` file is included; the maintainer confirms the choice before any public release.
- No KubeSwift UI source code, styles, components or protobuf definitions are copied. Forge components are implemented independently.
- Dependencies must use licenses compatible with Apache-2.0 distribution; CI reports dependency licenses and fails on strong copyleft licenses.
