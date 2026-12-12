# Risk register

| ID | Risk | Severity | Status | Mitigation / plan |
|---|---|---|---|---|
| R-01 | Gateway service account can impersonate any non-system user | High | Accepted with controls | Dedicated service account, no other workload uses it; optional `resourceNames` restriction for groups; documented; token passthrough mode evaluated later (ADR-0004). |
| R-02 | Sessions live in one gateway process; no horizontal scaling or failover of the gateway | Low | Accepted | Chart enforces one replica; a restart signs users out (ADR-0005). |
| R-03 | Components need inline styles | Low | Closed | Styles carry a nonce that is new on every load; the CSP has no `unsafe-inline`. Browser tests fail on any violation. |
| R-04 | Audit records depend on the cluster's log pipeline | Medium | Mitigated | Records have their own stream that the log level does not affect, and share an ID with the API server's audit log (ADR-0021). Shipping them to a durable store and turning on API server auditing stay with the operator (install guide). |
| R-05 | Beskar7 PhysicalHost write access is effectively admin-level (it chooses BMC address and images) | High | Documented | Example RBAC profiles grant PhysicalHost writes only to infrastructure operators; UI warns. |
| R-06 | Paused hosts can still be claimed (no maintenance mode upstream) | Medium | Documented | UI does not present pause as maintenance; upstream dependency recorded. |
| R-07 | Deleting a claimed PhysicalHost removes it immediately without power off or wipe | High | Mitigated | The gateway refuses to delete a host with `consumerRef` unless the request overrides it; the console explains the claim and asks for the override and the typed name (ADR-0019). kubectl is not affected. |
| R-08 | Event, condition and object text may contain unexpected secrets | Medium | Mitigated (partial) | URL userinfo, bearer tokens and basic authorization removed from text; inline kubeadm file contents, passwords, join tokens and keys blanked in objects. Commands in a KubeadmConfig and cluster topology variables are shown as they are: keep secrets out of them. Extend patterns as found. |
| R-09 | Angular 20 LTS ends 2027-05 | Low | Tracked | Upgrade ADR before EOL. |
| R-10 | An open tab keeps an unattended session alive through reconnecting live lists and polls | Medium | Mitigated | Only reported user input restarts the idle timer (ADR-0005). |
| R-11 | Over HTTP/1.1 the watch streams of two or three tabs use up the browser's connections, and pages stop loading or updating | Medium | Documented | The install guide requires HTTP/2 at the ingress. Releasing the streams of hidden tabs is planned with the M8 performance work. |
| R-12 | Many signed-in users at once, or large lists, may use up the gateway's memory or CPU | Low | Open | Calls, API requests, watch streams and sessions are limited per user, not in total. Two users sending the most expensive requests that are let through, 16 at a time each, stayed within the chart's 256 MiB on 2026-12-12, with little to spare. More users and large inventories are to be measured with the M8 performance work. |
