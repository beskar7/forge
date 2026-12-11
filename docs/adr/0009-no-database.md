# 0009: No database, broker or shared privileged cache

- Status: Accepted
- Date: 2026-12-11

## Decision

Kubernetes is the only store. The gateway keeps sessions and bounded discovery caches in memory and holds no resource cache populated with its own privileges. Each list and watch runs with the caller's identity; per-user concurrent watches are capped (default 32).

## Consequences

- No second inventory database and no data that can bypass RBAC.
- Historical charts are limited to what Kubernetes events and object timestamps provide; Forge shows nothing it cannot source.
- A shared informer cache with per-request authorization filtering may be considered later, with an ADR, if measurements show API server load is a problem.
