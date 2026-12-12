# Risk register

| ID | Risk | Severity | Status | Mitigation / plan |
|---|---|---|---|---|
| R-01 | Gateway service account can impersonate any non-system user | High | Accepted with controls | Dedicated service account, no other workload uses it; optional `resourceNames` restriction for groups; documented; token passthrough mode evaluated later (ADR-0004). |
| R-02 | Sessions live in one gateway process; no horizontal scaling or failover of the gateway | Low | Accepted | Chart enforces one replica; a restart signs users out (ADR-0005). |
| R-03 | Material components need `style-src 'unsafe-inline'` | Medium | Open (M1) | Measure; prefer nonce-based styles via `CSP_NONCE` if Angular supports it for Material; otherwise document the narrow allowance (styles only). |
| R-04 | Audit records depend on the cluster's log pipeline | Medium | Open | Structured `audit=true` records; ship to a durable sink in production (operations guide). |
| R-05 | Beskar7 PhysicalHost write access is effectively admin-level (it chooses BMC address and images) | High | Documented | Example RBAC profiles grant PhysicalHost writes only to infrastructure operators; UI warns. |
| R-06 | Paused hosts can still be claimed (no maintenance mode upstream) | Medium | Documented | UI does not present pause as maintenance; upstream dependency recorded. |
| R-07 | Deleting a claimed PhysicalHost removes it immediately without power off or wipe | High | Open (M7) | Delete workflow shows claim state and requires typed confirmation; blocks by default when `consumerRef` is set. |
| R-08 | Event, condition and object text may contain unexpected secrets | Medium | Mitigated (partial) | Userinfo and bearer redaction in text; inline kubeadm bootstrap file contents and passwords blanked in objects; extend patterns as found. |
| R-09 | Angular 20 LTS ends 2027-05 | Low | Tracked | Upgrade ADR before EOL. |
| R-10 | An open tab keeps an unattended session alive: live lists reconnect every 5 to 10 minutes and status views poll, and each request resets the idle timer | Medium | Open (M7) | The absolute lifetime (12 h by default) and sign-out still end sessions. Plan: background requests no longer count as activity. |
