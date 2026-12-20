# 0024: User management: local accounts and access, as the signed-in user

- Status: Accepted
- Date: 2026-12-14

## Context

Forge had no user management. Who may sign in comes from the identity provider, or for local accounts ([ADR-0011](0011-local-accounts.md)) from a file in a Secret that the operator edits by hand, with password hashes made by `forge-gateway hash-password`. What each person may do comes from Kubernetes RBAC: the gateway impersonates the user ([ADR-0004](0004-kubernetes-authorization.md)), and the chart offers example profiles (ClusterRoles such as `<release>-viewer`) that an operator binds with `rbacProfiles.bindings` or with kubectl.

On 2026-12-14 the maintainer decided that Forge manages both accounts and access, and that it does so as the signed-in user, like every other change: the gateway gets no new rights.

## Decision

One service, `UserManagementService`, holds both parts, plus `GetUserManagementStatus`, which tells the console which parts the gateway supports and whether the signed-in user may use them (an access review as the user).

### Local accounts

- Available when the gateway runs with local accounts. In OIDC mode the account calls answer `FailedPrecondition`: accounts live in the identity provider.
- The gateway knows the Secret that holds the account file (`FORGE_LOCAL_ACCOUNTS_SECRET`, `namespace/name`, and `FORGE_LOCAL_ACCOUNTS_KEY`), set by the chart from `gateway.localAccounts`.
- Every call reads and writes that Secret **as the signed-in user**. Only people whose own RBAC allows `get` and `update` on that one Secret can list or change accounts. The chart's new profile `accounts` is a Role granting exactly that (`resourceNames` of the Secret).
- `ListLocalAccounts` returns username, display name, email, groups and whether the account is disabled, plus the Secret's `resourceVersion`. Password hashes never leave the gateway.
- `CreateLocalAccount`, `UpdateLocalAccount` (groups, display name, email, disabled), `SetLocalAccountPassword` and `DeleteLocalAccount` each carry the `resourceVersion` the admin saw. The gateway re-reads the Secret, refuses with `Aborted` if it changed, applies the one change, validates the whole file with the same parser that loads it, and writes it back with that `resourceVersion`, so concurrent edits never overwrite each other.
- Passwords follow the existing rules (at least 12 characters) and are hashed with Argon2id in the gateway. They are never logged, audited or returned.
- An admin cannot delete or disable the account they are signed in with, and the file always keeps at least one enabled account.
- The caller's own account must still be in the Secret as they signed in with it: enabled, with the same password and groups. Otherwise the change is refused. An admin who was just disabled or removed, also with kubectl, therefore cannot undo it from a session that is still open. Granting and revoking access is checked in the same way, if the caller may read the Secret. A missing or invalid account file does not prevent it.
- A change made on the page is in force at once, for sign-in and for open sessions: the gateway uses the file it has just written. Kubernetes updates the mounted file only after a delay (one to two minutes), so for three minutes the gateway ignores the contents that were replaced; any other content of the file wins. Two consequences: a Secret put back to exactly a replaced content with kubectl or GitOps in that time takes effect only after the three minutes, and a kubectl change made shortly before one on the page can show up late and be in force for a moment. If the answer to a write is lost, the change waits for the mounted file. Changes made in another way take effect when the mounted file shows them (ADR-0011). If the gateway restarts within the delay, it starts with the old file until Kubernetes has updated it. Before 0.1.0-rc.5, changes made on the page waited for the mounted file too.
- Changes to accounts run one at a time, since each may hash a password (64 MiB).
- Writing the file drops comments and reorders nothing else: accounts keep their order, other keys of the Secret are kept.

### Access

- Access is a set of **grants**: a Forge profile given to a user or group, cluster-wide or in one namespace. Profiles are the chart's RBAC profiles; the gateway knows their names from `FORGE_RBAC_PROFILE_PREFIX` (the chart's full name, set when `rbacProfiles.create` is on). Without it the access calls answer `FailedPrecondition`.
- Profiles and where they apply:

  | Profile | Scope |
  | --- | --- |
  | `viewer`, `operator`, `provisioner` | all namespaces (ClusterRoleBinding) or one namespace (RoleBinding to the ClusterRole) |
  | `metrics`, `access` | all namespaces |
  | `configuration` | the Beskar7 namespace (RoleBinding to the Role) |
  | `components` | the Beskar7 namespace and the component namespaces (one RoleBinding each) |
  | `accounts` | Forge's namespace, local accounts only (RoleBinding to the Role) |

- `ListAccess` lists, as the user, the ClusterRoleBindings and RoleBindings that refer to a profile role, and returns one grant per subject. That includes ServiceAccounts, and bindings in a scope Forge does not grant the profile in (`components` cluster-wide, for example), which are marked. Subjects are shown without the configured username or groups prefix, and with it.
- `GrantAccess` creates the binding(s) for one subject, named `<prefix>-<profile>-<hash>` and labelled `forge.beskar7.io/grant` with a grant ID, as the user. The API server's escalation check applies: the user needs `bind` on the profile role, or every permission it grants. The chart's new profile `access` grants `get`, `list`, `watch`, `create` and `delete` on (Cluster)RoleBindings and `bind` on the Forge profile roles only.
- `RevokeAccess` deletes the bindings of one grant Forge created, each with a UID precondition. It also reaches bindings in namespaces that were among the fixed ones when the grant was made. If one cannot be deleted it still deletes the others, and says how many are left. Bindings that Helm or someone else created are listed but not changed: the response says who manages them.
- A grant of `configuration`, `components` or `accounts` takes no namespace: it is bound in that profile's fixed namespaces. `metrics` and `access` are always cluster-wide.
- The prefix is added by the gateway, so an admin types the name as the identity provider or the account file has it (`lena`, `platform-viewers`).

### Both

- The service is audited like other changes, with the quiet audit interceptor (no refusal messages, which could repeat input); the action names are `create-local-account`, `set-local-account-password` and so on. Records of account changes name the groups added and removed and whether the account is disabled, and only that display name or email changed. Records of a revoke name the profile, the subject and the namespace.
- The console has a Users page with two tabs, Accounts (local mode) and Access. Each tab appears only if `GetUserManagementStatus` says the user may use it.

## Consequences

- An install can be administered from the console alone: create an account, give it a profile, reset a password, revoke access.
- `access` is a powerful profile. Kubernetes cannot limit `delete` on bindings by label, so whoever holds it can delete any (Cluster)RoleBinding with kubectl, cluster-admin ones included, though Forge itself only deletes the bindings it created. It cannot grant more than the Forge profiles, because `bind` is limited to their names, but `bind` has no scope: with kubectl a holder can bind `components` cluster-wide (list Pods and Deployments everywhere, including their environment) and bind a Role named like `configuration` or `accounts` in any namespace. The scopes in the table above are what Forge creates, not a limit Kubernetes enforces. Give it to cluster administrators only. An admission policy that allows binding deletes only with the grant label can narrow it; Forge does not install one.
- A binding counts as a Forge grant only if it has the label, one subject, and the name and ID Forge derives from its profile, subject and namespace. A copied label neither hides a binding in a grant's row nor lets a revoke delete it.
- `accounts` lets its holders replace any account's password, including other admins', and put any account in any group. Its holders can therefore do whatever any local account or group may do.
- In local mode `access` leads to the same place: its holders can grant themselves `accounts`. So `access` is worth at least the strongest group bound to local accounts in the cluster, not only Forge's profiles. Give both to the same people.
- Grants belong to a name, not to an account. Deleting an account leaves the grants of its name, and a later account of that name has them. The console says so before it deletes.
- Access management only knows the chart's profiles. Other roles appear neither in the list nor in the grant form; manage those with kubectl.
- Grants made in the console are not in the Helm values. A later `helm upgrade` keeps them (Helm does not own them), and `helm uninstall` leaves them; the install guide says how to find them (`-l forge.beskar7.io/grant`).
