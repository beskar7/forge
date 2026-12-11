# 0014: YAML workspace: multi-document review and apply through the existing mutations

- Status: Accepted
- Date: 2026-12-11

## Context

Operators keep Beskar7 and Cluster API objects as multi-document YAML: examples, GitOps repositories, exports from one cluster to another. Forge edits one object at a time (ADR-0006). Importing a file meant either `kubectl apply` outside Forge, losing Forge's protected-field rules and previews, or opening each object by hand.

Options considered:

- **A gateway `Apply` RPC taking the whole file.** One request, but it duplicates create and update semantics. It also invites server-side apply, which ADR-0006 rejected because Forge would co-own every field it sends.
- **A transaction across documents.** Kubernetes has none. An "undo on failure" like ADR-0013's would delete objects the user meant to keep, or revert updates to objects other people may have changed since, so it is only safe for a fixed, known set of objects.
- **Per-document create or update in the browser, through the existing RPCs.** Every rule the gateway already enforces (allowlist, protected paths, redaction placeholders, resourceVersion test, the user's RBAC) applies unchanged.

## Decision

A workspace page (`/workspace`) takes multi-document YAML pasted, read from a local file, or loaded from the cluster (every object of one kind in one namespace, without status). It never fetches URLs.

- **Parse.** Each document is parsed with the same YAML 1.1 rules as the single-object editor. Literal `<<` keys, integers beyond 2^53, binary and timestamp values are refused, each with its document and line. Empty documents are skipped. Each document must name `apiVersion`, `kind` and `metadata.name`. A kind outside the allowlist, or one the gateway does not permit to create or update, is refused with the reason. Secrets are always refused and the user is pointed at the write-only credential flows. A namespaced kind without a namespace takes the namespace selected in the shell; a document repeating an object already in the file is refused.
- **Review.** Each document is read live as the user.
  - Not found: a server-side dry-run create.
  - Found: a server-side dry-run update of the document against the live object. Its resourceVersion is the live one at review time. If the document carries a `uid` that differs from the live object's, it is refused as a different object with the same name. `status` is dropped before sending.
  - Kinds the object pages never edit in place keep that rule here: the workspace may create Beskar7Machines, Beskar7MachineTemplates, Beskar7ClusterTemplates and Clusters, but refuses a document that would change an existing one (an unchanged one passes, so a loaded round trip still works), with the same reason the pages give (templates are cloned, machines roll out from templates). The gateway permits those updates and RBAC decides them; this is console policy, kept in one place (`core/edit-policy.ts`) for the pages and the workspace.
  - An update makes the object equal to the document, like `kubectl replace` and unlike `kubectl apply`: fields the document leaves out are removed, unless they are protected, in which case the update is refused. The diff shows every removal before anything is applied.
  - The review shows, per document, the action (create, update, unchanged), a line diff against the live object, the JSON Patch operations and any warnings or refusals. Apply is offered only when every document passed.
- **Apply.** Documents are applied one at a time, in file order, with the reviewed resourceVersions. Unchanged documents are skipped. Apply stops at the first failure and reports what was applied, what failed and what was not attempted. A changed object (resourceVersion test) fails as stale, and the user reviews again. Leaving the page stops the apply before the next document; the request in flight still completes.
- **No undo.** Objects already applied stay. The report says so, and names them.

## Consequences

- The workspace adds no RPC and no gateway privilege. It is as safe as editing each object in turn, and no safer.
- File order is apply order. A dry run cannot see objects created earlier in the same file. A document whose admission depends on one before it can fail its review, even though it would pass at apply. The review marks such failures, and the user can apply the file in two parts.
- Loading from the cluster gives a round trip (export, edit, review, apply). Copying objects to another namespace also works from it, after removing finalizers, owner references and redacted annotations, which Forge never sets on create (the review refuses them with that reason). Cross-cluster copies go through files, since Forge serves one cluster.
