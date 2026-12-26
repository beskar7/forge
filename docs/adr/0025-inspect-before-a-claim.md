# 0025: Inspect a host before a claim, as a confirmed host operation

- Status: Accepted
- Date: 2026-12-20

## Context

From v0.16, Beskar7 inspects an `Available`, unclaimed host when `spec.inspection.request` gets a new value. The report makes the host eligible for machines that check hardware at claim time (`matchAt: Claim`), and shows what a server is before anything is installed on it.

The field looks harmless and is not. Beskar7 boots the server, restarts it without a shutdown if it is on, and forces it off at the end, also if it was on before. In some states the request is only recorded and never acted on, in others it waits and fires later. Beskar7 v0.15 serves the same field and ignores it.

## Decision

- **A host operation, not a form field.** "Inspect now" on the host page joins the operations of [ADR-0019](0019-host-operations.md): a confirmation for the host as it is now, withdrawn when that changes, sent as one ordinary update as the signed-in user. `spec.inspection` stays out of the Form tab.
- **Offered only where Beskar7 is expected to act at once:** the host is `Available`, not claimed, paused or deleted, has no request waiting, and is not known to be wiped first. Three cases remain (Beskar7 v0.17 adds two more: a pre-boot hook on the host, which the confirmation names, and the limit on inspections at once, which the page names while the request waits) in which it does not start at once. The BMC can fail just after the request, which then waits for it. A pool member without a recorded wipe is wiped first if host pools are on, and the request is then ignored; the confirmation says so. And the version can be unknown, see below. A request that is left waiting is named on the page, with how to withdraw it.
- **The power is stated.** The confirmation says that the server is restarted, and that it is off afterwards. Unless the last power reading is Off, the host name must be typed, because something may be running on the server.
- **The operator chooses the inspector.** Beskar7 has no default for it. The form starts with the URL the host used last, and offers the ones that machine templates in the host's namespace use. Templates elsewhere are left out, so that whoever may write one there cannot get an image suggested for this server. They are read as the signed-in user; without that right there is no suggestion. A URL with credentials is refused.
- **The capability follows the manager's version.** The schema does not tell v0.15 from v0.16, so the gateway reads the version from the manager's image tag and reports `beskar7.reinspect` as available or unavailable. A manager that runs the controllers and is older than v0.16 makes it unavailable. If a tag names no release, or an older manager serves callbacks, the capability is unknown. The operation is then offered with a warning that an older Beskar7 only stores the request.
- **The result is shown as Beskar7 records it:** a step with its start, end and failure message, and the report on the Hardware tab. Forge starts no second run by itself.

## Consequences

- Nothing new is needed in RBAC: `patch` on `physicalhosts` already allows it.
- The gateway does not refuse `spec.inspection` in other updates. The YAML tab and the workspace warn about them.
- There is no operation to cancel a run. It ends by itself at the onboarding timeout; removing `spec.inspection` on the YAML tab ends it earlier, and the server is forced off.
- Inspecting several hosts at once is not offered.

## Addendum: automatic inspection (2026-12-26)

Beskar7 v0.17 adds `spec.inspection.policy`. With `OnRegistration` it inspects a free host by itself, once after registration and after every wipe, and no machine can claim the host before an inspection has reported.

- **Two more host operations**, "Inspect automatically" and "Stop automatic inspection", under the same rules as Inspect now. The confirmation says what happens to this host now: it is booted at once, later, or not at all. The name must be typed only if a server that may be on is restarted. Turning it off says when machines can then claim the host without a report.
- **A choice in the registration form**, off by default. The review step says that the server is restarted, because its power state is not known yet.
- **A capability of its own**, `beskar7.inspection-policy`, read from the manager's version like `beskar7.reinspect`. If the version is unknown the operation is offered with a warning; an API server whose CRD lacks the field refuses the change, because the gateway asks for strict validation.
- **Pre-boot hooks are shown, not removed.** They belong to other controllers, which know when the server may boot. Removing one can start a wipe, so the console offers no button for it; the YAML tab still allows it, with a warning.
