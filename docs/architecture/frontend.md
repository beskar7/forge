# Frontend

Angular 20.3 standalone application (ADR-0002).

## Structure

| Path | Content |
|---|---|
| `src/app/core/` | Transport, session, capability and theme services, error handling |
| `src/app/shell/` | Application shell: sidebar, breadcrumbs, namespace selector, user menu |
| `src/app/shared/` | Status plate, resource table, condition list, key-value list, YAML editor, form building blocks |
| `src/app/features/<area>/` | Lazy-loaded feature routes (overview, hosts, pools, machines, templates, clusters, events, settings) |
| `src/app/gen/` | Generated Connect clients (never edited) |
| `src/styles/` | Material bridge and Forge styles; `vendor/beskar7-design/` is generated, never edited |

## Conventions

- Signals for state, `inject()` for dependencies, signal inputs and outputs, `app` selector prefix, separate template and SCSS files.
- Every resource detail page has a stable URL: `/<area>/<namespace>/<name>` (for example `/hosts/lab/node-01`). Filters and sorting are query parameters. When more than one management cluster is supported, a `/c/<cluster>` prefix is added and unprefixed URLs resolve to the default cluster.
- Live lists: list, then watch from the returned resource version; resume on stream end; relist on `OUT_OF_RANGE`; exponential backoff with jitter on errors; stale indicator while disconnected.
- The session is bootstrapped from `GET /auth/session`; the CSRF token lives only in memory and is attached to every RPC by a Connect interceptor.
