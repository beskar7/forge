# Authorization

See [ADR-0004](../adr/0004-kubernetes-authorization.md) for the decision and the [threat model](../security/threat-model.md) T-04 and T-05.

## Identity mapping

| Setting | Default | Effect |
|---|---|---|
| `--oidc-username-claim` | `email` | Claim used for the Kubernetes username. With `email`, `email_verified` must be true. |
| `--oidc-username-prefix` | `forge:` | Prepended to the username. |
| `--oidc-groups-claim` | `groups` | Claim used for groups. |
| `--oidc-groups-prefix` | `forge:` | Prepended to each group. |
| `--oidc-allowed-groups` | empty | If set, only these IdP groups pass through. |

Local accounts ([ADR-0011](../adr/0011-local-accounts.md)) use the same prefixes and group allowlist, so RBAC bindings look the same in both modes. The dev mode identity goes through the same mapping.

The gateway checks names at three points:

- At start-up it refuses an empty username or groups prefix, a prefix that begins with `system:`, and an empty username claim. Without a prefix, an IdP name would be a real Kubernetes subject, such as `kubeadm:cluster-admins`.
- At sign-in it refuses a username, and drops a group, that is empty, begins with `system:`, has white space around it or contains control characters.
- Before each call to the API server it checks the identity again the same way.

The chart's values schema refuses the same prefixes before anything is installed.

## Enforcement layers

1. Gateway kind allowlist and verb policy (Forge-wide; independent of the user). Secrets are not on the allowlist.
2. Gateway protected-path policy for updates and creates, and the delete checks for claimed hosts and control plane Machines.
3. Kubernetes RBAC and admission for the impersonated user (authoritative).

UI visibility of buttons uses `CheckAccess` and is a convenience only.

## Gateway rights

The gateway's ServiceAccount has a ClusterRole with `impersonate` on users and groups, and a Role in the Beskar7 namespace to list Deployments (version, controller and host pool reporting). It has no other rights on workload resources. Kubernetes RBAC cannot restrict impersonation by name prefix; the gateway's own checks above do that.

## RBAC profiles

With `rbacProfiles.create: true` the chart (`templates/rbac-profiles.yaml`) creates these roles. `rbacProfiles.bindings` maps a role to IdP group names; the chart adds the groups prefix.

| Profile | Kind | Grants | Binding |
|---|---|---|---|
| `viewer` | ClusterRole | get, list, watch on Beskar7 kinds, Cluster API kinds (clusters, machines, machine sets and deployments, health checks, cluster classes), KubeadmControlPlanes, KairosControlPlanes, KubeadmConfigs and templates, Events; get and list on Namespaces | ClusterRoleBinding |
| `operator` | ClusterRole | viewer, plus all write verbs on Beskar7Machines, Beskar7MachineTemplates, Clusters, MachineDeployments and MachineHealthChecks, and delete on Machines. PhysicalHosts, pools and Beskar7 cluster kinds stay read-only. | ClusterRoleBinding |
| `provisioner` | ClusterRole | get, list, patch on PhysicalHosts; get, list, create, delete on Beskar7Clusters, Beskar7Machines, Clusters and Machines | RoleBinding per namespace, from the Users page or by hand; `rbacProfiles.bindings` binds it in every namespace |
| `configuration` | Role in the Beskar7 namespace | list Deployments | RoleBinding there |
| `components` | ClusterRole | list Deployments and Pods | RoleBinding in the Beskar7 namespace and each of `gateway.componentNamespaces` |
| `logs` | Role in the Beskar7 namespace and each of `gateway.componentNamespaces`, only while `rbacProfiles.bindings.logs` names a group | get on `pods/log`; list Deployments and Pods | RoleBinding in each of them, from the chart only |
| `metrics` | ClusterRole | get on the non-resource URL `/metrics` | ClusterRoleBinding |
| `access` | ClusterRole | get, list, watch, create, delete on ClusterRoleBindings and RoleBindings; bind on the profile roles | ClusterRoleBinding |
| `accounts` | Role in Forge's namespace, local accounts only | get and update on the one Secret with the account file | RoleBinding there |

Apart from `accounts`, on its one Secret, no profile grants anything on Secrets. Host and pool writes choose BMC endpoints and boot images, so they are left to an infrastructure-admin role that administrators define themselves.

Notes per profile:

- **configuration** ([ADR-0016](../adr/0016-component-configuration.md)): `GetComponentConfiguration` runs as the user. Manager arguments can hold credentials, so this is separate from viewer.
- **components** ([ADR-0017](../adr/0017-component-health.md)): `GetComponentHealth` runs as the user. Every signed-in user still learns, through the gateway's own Deployment list, whether a Beskar7 manager is available.
- **logs** ([ADR-0027](../adr/0027-controller-logs.md)): `GetControllerLog` runs as the user. The profile is for operators of the management cluster, not for tenants:
  - The logs name hosts, machines, clusters and addresses of all namespaces, whatever the holder may read otherwise. Forge removes the forms of secrets it knows; a log can hold others.
  - With kubectl, a holder can read the log of every Pod in these namespaces, not only of the controllers, and without the cleaning. If Forge runs in one of them, that includes its audit records. A holder can also read the Deployments and Pods there, as with `components`. Keep namespaces with other workloads out of `gateway.componentNamespaces`.
  - It is given in the chart's values only. The Users page shows who has it, the gateway refuses to grant it, and `access` has no `bind` on it. Two detours remain: with local accounts, a holder of `accounts` can put an account in a group that has `logs`, and `access` can grant itself `accounts`; and Kubernetes lets somebody with both `access` and `logs` pass `logs` on with kubectl.
  - Whoever has the same right from elsewhere, such as a cluster administrator or a holder of the built-in `view` role in these namespaces, can use the page without the profile.
- **metrics** ([ADR-0018](../adr/0018-metrics.md)): Prometheus does not know the user, so the gateway first asks Kubernetes with a SelfSubjectAccessReview as the user, and queries Prometheus with its own configuration only when that is allowed. The right also opens the metrics of the API server and of other components.
- **provisioner** ([ADR-0013](../adr/0013-guided-provisioning.md)): the flow also needs create and delete on Secrets, which an administrator adds with a namespaced Role. These verbs apply to every object of those kinds in the bound namespace, not only the flow's own: a holder can patch any host field (including its claim) and delete any Cluster or Machine there (and, with the Secret Role, any Secret), directly with kubectl. Bind it with a RoleBinding (a grant in one namespace on the Users page), only in the namespaces where hosts may be provisioned, and only to people trusted with that. `rbacProfiles.bindings.provisioner` binds it in every namespace. ADR-0013 sketches an admission policy that narrows it.
- **access** and **accounts** ([ADR-0024](../adr/0024-user-management.md)): both administer Forge. Holders of `accounts` can put any local account in any group, and holders of `access` can grant themselves `accounts`, so in local mode either is worth the strongest group bound to local accounts.
- **BMC credentials** ([ADR-0012](../adr/0012-write-only-bmc-credentials.md)): registering or rotating credentials from the console needs create or patch on Secrets, which no profile grants.
