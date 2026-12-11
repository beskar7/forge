# 0006: Mutations: diff-based JSON Patch with resourceVersion test

- Status: Accepted
- Date: 2026-12-11

## Context

Edits must preserve fields the form does not represent, never take ownership of controller-owned fields, detect stale edits and never force conflicts. Options considered:

- Server-side apply of the full object: Forge would co-own every field it sends, including controller-written spec fields such as `spec.consumerRef`. Later Forge applies could revert controller writes.
- PUT: replaces the whole object, racing controllers.
- JSON merge patch: cannot express list element changes safely and has no precondition.

## Decision

`Update` receives the full desired object including the `metadata.resourceVersion` the edit was based on. The gateway:

1. Reads the live object as the user and rejects the edit (`ABORTED`) if its resourceVersion differs, or (`FAILED_PRECONDITION`) if the UID differs or deletion has started.
2. Computes an RFC 6902 patch from the live object to the desired object (maps by key, lists and scalars replaced whole), ignoring server-managed metadata. A request whose `status` differs from the live (redacted) status is rejected rather than silently ignored; omitting `status` is allowed, and an empty or null status matches an object without one. Editors should drop `status` before submitting, since a YAML round trip can reformat it (timestamps, large integers).
3. Rejects the request if any operation touches a protected path: `status`, identity metadata, `finalizers`, `ownerReferences`, `managedFields`, Beskar7's HMAC-signed annotations and their `-binding` siblings, `force-release`, `clusterctl.cluster.x-k8s.io/*` annotations, Cluster API owned labels, and per-kind controller-owned fields (`PhysicalHost.spec.consumerRef`, `spec.consumerPool`, `Beskar7Machine.spec.providerID`). Enforcement is in the gateway; the frontend mirrors it for usability only.
4. Sends the patch with a leading `test` operation on `/metadata/resourceVersion`, field manager `beskar7-forge`, `fieldValidation=Strict`, optionally `dryRun=All`.

`Create` rejects protected annotations, labels, finalizers, owner references and the per-kind protected spec paths (for example `spec.consumerRef` on PhysicalHost and `spec.providerID` on Beskar7Machine), strips status and server metadata, and supports dry run. `Delete` requires a UID precondition and accepts a resourceVersion precondition.

Clients edit the redacted view of an object, and the diff runs against the redacted live object. Because lists are replaced whole, an edit next to a redacted element would otherwise send the redaction placeholder to the cluster. Before patching, the gateway restores the live value for every placeholder whose enclosing object is unchanged (same element at the same position) and rejects the edit if a placeholder appears anywhere else, so redacted text never overwrites real data. Patch operations always carry `value` for `add`, `replace` and `test`, including an explicit `null`.

Objects are decoded with the Kubernetes JSON decoder so integers stay `int64`, and both sides of the diff are normalized to `int64` before comparison, so values above 2^53 never produce spurious or lossy patch operations.

## Consequences

- Admission webhooks, CEL immutability rules and RBAC still apply.
- High-impact annotations such as `force-release` are only settable through dedicated, confirmed workflows (M7), never through ordinary editing.
- The response lists the operations sent, which the UI shows as the apply preview.
