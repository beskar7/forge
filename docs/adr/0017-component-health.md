# 0017: Component health: read as the user, warn everyone when no controller runs

- Status: Accepted
- Date: 2026-12-12

## Context

When the Beskar7 manager does not run, the console looks normal: hosts and machines keep the last state it recorded, and changes are accepted but have no effect. Operators also need to see whether the Cluster API controllers run, and which versions are installed.

Deployments and Pods show more than health. Their arguments and environment can hold credentials (ADR-0016), and termination messages are free text from a program.

## Decision

- **Components tab.** `SystemService.GetComponentHealth` lists Deployments and Pods **as the signed-in user** in the Beskar7 namespace and in the namespaces set in `gateway.componentNamespaces`. There is no cluster-wide search: it would need a much wider grant. The chart's `rbacProfiles` include a `components` role, bound only in those namespaces.
- **What is returned.** Replica counts, the image tag, Deployment condition messages (sanitized), and per Pod its phase, readiness, restarts, waiting reason, and the reason and exit code of the last termination. Arguments, environment variables and termination messages are never returned.
- **State.** A Deployment scaled to zero is "Stopped", not healthy. A rollout past its deadline or one that cannot create Pods is "Degraded", not "Rolling out". A namespace that cannot be read says why, and the others are still shown.
- **Notice for every user.** Whether a Beskar7 manager that reconciles is available is a capability, `beskar7.controller`, read with the gateway's own right to list Deployments there (version reporting). When none is, the Overview and Diagnostics pages say so. An instance that only serves callbacks (`--controllers=none`) does not count. When the check itself fails, or the manager's arguments do not say whether it reconciles, the notice says that Forge could not check, so a missing warning never stands for a failed check.

## Consequences

- Every signed-in user learns whether the Beskar7 controller runs, as they already learn its version. They learn nothing else about it without the role.
- An instance outside the configured namespace, or outside the cluster, is not seen. The notice says that another instance may run elsewhere.
- Leader election is not evaluated. Forge does not detect two managers that act on the same objects.
- Metrics and logs are not part of this decision.
