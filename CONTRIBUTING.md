# Contributing

## Workflow

1. Branch from `main`; one concern per pull request.
2. Commits are signed off for the [Developer Certificate of Origin](https://developercertificate.org/): `git commit --signoff`.
3. Run `make verify` (formatting, lint, generated-code drift, tests) before pushing.
4. Pull requests describe the problem, the implementation, architectural and security implications, tests, and documentation updates. UI changes include screenshots; mutation changes include authorization evidence.
5. Architecture changes add or update an ADR in `docs/adr/`. Feature changes update `docs/feature-coverage.md`.
6. Changes that users, operators or API clients see add an entry under "Unreleased" in [CHANGELOG.md](CHANGELOG.md). Changes to `proto/` follow the API rules in [ADR-0022](docs/adr/0022-versioning.md): within `forge.v1alpha1` only compatible changes, which CI checks.

## Rules

- Never edit generated files: `gateway/gen/`, `frontend/src/app/gen/`, `frontend/src/styles/vendor/beskar7-design/`.
- Do not copy code, styles or protobuf definitions from AGPL-licensed projects.
- Never commit credentials, kubeconfigs, lab addresses or unsanitized evidence.
- Do not document planned functionality as implemented.
