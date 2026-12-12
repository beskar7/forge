# 0018: Metrics: fixed queries to an existing Prometheus

- Status: Accepted
- Date: 2026-12-12

## Context

The Beskar7 manager exports metrics on port 8443 over HTTPS, to callers that Kubernetes allows to get `/metrics`. They answer questions that objects cannot: how long provisioning takes, how often BMC connections fail, how many attempts found no host. The installs ship no Service for the port, and Forge must work without a monitoring system.

The gateway could read the manager directly. It would have to send its own service account token, which may impersonate users, to a Pod whose certificate it cannot verify. One reading also gives totals since the process started, not what happened in a period.

## Decision

- **Source.** The gateway queries a Prometheus server that an administrator configures (`gateway.prometheus`). It never reads the manager itself. Without a server, Forge says so and shows no numbers.
- **Queries are fixed.** The user picks one of three periods. Nothing from the request reaches PromQL, and the gateway is not a proxy to Prometheus.
- **Authorization.** The gateway asks Kubernetes, as the signed-in user, whether they may get `/metrics`: the right the manager itself asks for. Only then does it query Prometheus. The numbers cover all namespaces, so a right on one namespace is not enough.
- **First events count.** `increase()` ignores the value a series starts with, and Beskar7 creates most series with their first event. A query adds that value when the series began in the period: the target was already collected without it, or every process seen in the period also started in it. Otherwise Prometheus may have just begun to look, and the value may be old.
- **What is left out.** `beskar7_controller_reconciliation_total` counts clusters only, so the `controller_runtime_reconcile_total` of the Beskar7 controllers is used. Successful host claims also count each look at a host that the machine already holds, so only claims without a host are shown. Waiting for a host pool to become available is not recorded as a claim; the tab says so. Checked against Beskar7 v0.14.0.
- **No silent gaps.** One failed query fails the whole read. "None recorded" appears only while Prometheus receives the metrics. Warnings from Prometheus are passed on as "may be incomplete". The tab says when collection began later than the period.
- **Credentials.** A token comes from a Secret, is sent over https only, and redirects are not followed. Failure details go to the gateway log, not to the user.

## Consequences

- The counts are estimates, because Prometheus extrapolates between samples. Objects and events stay the source for single cases.
- When the manager restarts inside its Pod, its counters start again under the same labels. If a counter reaches its old value before Prometheus sees it lower, those events are lost, which is likely for rare ones. PromQL cannot repair that, so the tab warns about a restart in the period. A new Pod has new labels and loses nothing.
- Gaps in the collection are not detected, except at the start of the period.
- On a server that collects several clusters, the administrator must set `selector`. Forge cannot tell that it is missing, and the numbers of all clusters then add up.
- The right to get `/metrics` also opens the metrics of the API server and of other components. Kubernetes has nothing narrower.
- Metrics that Beskar7 adds later need a change in Forge.
