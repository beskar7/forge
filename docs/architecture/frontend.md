# Frontend

Angular 22.3 standalone application ([ADR-0002](../adr/0002-frontend-stack.md)). Connect clients over `@connectrpc/connect-web`, Angular Material 22.3, the `yaml` package for YAML, Lucide icons (`@lucide/angular`).

## Structure

| Path | Content |
|---|---|
| `src/app/core/` | Connect transport and clients with the session interceptor (`api.ts`), session, auth guard, activity reports, capabilities, namespace filter, theme, live lists (`live-list.ts`), shared inventory (`inventory.store.ts`), tab visibility, stale-tab recovery, edit and form policies, Kubernetes shapes and kind references, host cleaning rules, event helpers |
| `src/app/shell/` | Application shell: sidebar, breadcrumbs, namespace selector, theme switch, user menu, session banner, not-found page |
| `src/app/shared/` | Status plate and tones, conditions table, live indicator, controller notice, host pools availability notice, YAML view and editor (`resource-yaml`), schema form (`schema-form`, `resource-form`), update preview (`mutation.ts`), line diff and `diff-view`, provisioning `lifecycle`, row window for long tables, YAML helpers, age pipe and shared clock |
| `src/app/features/<area>/` | Lazy-loaded routes: `login`, `overview`, `hosts`, `pools`, `machines`, `templates`, `clusters`, `workspace`, `diagnostics`, `configuration` |
| `src/app/gen/` | Generated Connect clients (never edited) |
| `src/styles/` | Material bridge and Forge styles; `vendor/beskar7-design/` is generated, never edited |

| Feature | Pages |
|---|---|
| `login` | Sign-in: starts the OIDC redirect, or shows the local account form |
| `overview` | Inventory counts and the controller notice |
| `hosts` | List, detail with lifecycle, host operations, pool membership and credential rotation, registration |
| `pools` | List, detail, create |
| `machines` | List, detail, Machine delete, force release |
| `templates` | List, detail, create and clone |
| `clusters` | List, detail with scaling and pause, guided provisioning (`/clusters/provision`) |
| `workspace` | Multi-document YAML review and apply ([ADR-0014](../adr/0014-yaml-workspace.md)) |
| `diagnostics` | Problems, Events, Components and Metrics tabs, the diagnostic export, controller logs (`/diagnostics/logs`) |
| `configuration` | Beskar7 manager settings and Helm values export ([ADR-0016](../adr/0016-component-configuration.md)) |

## Conventions

- Signals for state, `inject()` for dependencies, signal inputs and outputs, `app` selector prefix, separate template and SCSS files. No global state library.
- Every resource detail page has a stable URL: `/<area>/<namespace>/<name>` (for example `/hosts/<namespace>/<name>`). Sorting and text filters are page state, not URL parameters. The namespace filter and theme are kept in local storage. One management cluster is served; URLs carry no cluster.
- The session is bootstrapped from `GET /auth/session`, which also reports the sign-in mode. The CSRF token lives only in memory and a Connect interceptor attaches it to every RPC. An `Unauthenticated` answer marks the session expired; the shell then shows the session banner and keeps the page visible.

## Live lists

`liveList()` lists a kind in pages of 500, then watches from the returned resource version. It resumes when the server ends the stream, relists on `OUT_OF_RANGE`, and retries other errors with exponential backoff (1 to 30 seconds, jittered). Permission, session, validation and not-served errors stop the loop. Changes are applied at most every 250 ms. A list keeps at most 5000 items and reports when it is truncated. When a tab has been hidden for 30 seconds its streams close, and they resume when it is shown again. `LiveIndicatorComponent` shows live, reconnecting or failed.

## Inventory store

`InventoryStore` holds one live list each for PhysicalHosts, Beskar7Machines and Clusters, scoped by the namespace filter. The shell counters, the overview and the list pages share it, so each kind has one watch. Detail pages and other kinds open their own lists.

## Mutations

Editing follows the same steps in the YAML editor, the schema form and the operation dialogs ([ADR-0006](../adr/0006-mutation-semantics.md)):

1. The edit starts from the object as loaded, including its resourceVersion. `status` and `managedFields` are not part of the editable text.
2. "Review" sends an update with `dryRun`. `previewUpdate` shows a line diff of the object before and after, the JSON Patch operations the gateway would send, and warnings (from the server, and wipe warnings for hosts).
3. Apply sends the same object without dry run. If the object changed in between, the resourceVersion test fails and the user reviews again.

Kinds Forge never updates in place (`core/edit-policy.ts`) show read-only YAML and no Form tab. The schema form ([ADR-0015](../adr/0015-schema-forms.md)) edits a copy of `spec` with validation from the schema and wording from `core/form-policy.ts`. Operations with large effects (host delete, Machine delete, scale down, force release) ask for the object's name where data or a running server is at stake. A confirmation is withdrawn when the object's relevant state changes ([ADR-0019](../adr/0019-host-operations.md), [ADR-0020](../adr/0020-cluster-operations.md)).

## Idle timeout

`ActivityService` listens for trusted user input (pointer, key, wheel, touch, click, input) outside Angular change detection. At most once a minute it sends `GetSession` with `X-Forge-Activity: 1`, which restarts the session's idle timer in the gateway. Polls, watches and retries do not send the header, so an unattended tab does not keep a session alive ([ADR-0005](../adr/0005-sessions.md)).

## Capability gating

`CapabilitiesService` loads `GetInfo` and `GetCapabilities` once and reports each capability as available, unavailable, degraded or unknown, with the gateway's reason. Pages use it to hide or explain what the cluster does not offer: host pools that are not served or not enabled, no running Beskar7 controller (`ControllerNoticeComponent`). Edit buttons also depend on `CheckAccess` (a SelfSubjectAccessReview as the user). Both are hints only; the gateway and the API server decide.
