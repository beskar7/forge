# Validation

Evidence levels: unit-tested, integration-tested, browser-tested, emulator-validated, VM-lab-validated, physical-hardware-validated, not yet validated. Emulated Redfish behaviour is never reported as vendor hardware qualification. Environment-specific addresses, credentials and raw evidence are kept outside Git.

## Lab environment (sanitized)

- Management cluster: k0s v1.34, Cluster API v1.13 core with kubeadm, k0s and Kairos providers, Beskar7 v0.13.0 controller.
- Hosts: disposable libvirt VMs registered as PhysicalHosts, each behind a sushy Redfish emulator; dedicated PXE network and boot service.
- Forge validation uses dedicated `forge-` namespaces and resource prefixes and removes what it creates.

## Scenario status

| Scenario | Description | Status |
|---|---|---|
| A | Inventory and registration | Not yet validated |
| B | Hardware inspection | Not yet validated |
| C | Host pools | Blocked: lab controller is v0.13.0 (no PhysicalHostPool) |
| D | Machine provisioning | Not yet validated |
| E | Configuration editing (form and YAML) | Not yet validated |
| F | Failure and recovery | Not yet validated |
| G | Authentication and authorization | Not yet validated |
| H | Terminal and console | Not applicable: no upstream console (ADR-0008) |
| I | Deprovisioning and cleaning | Not yet validated |
| J | Helm deployment lifecycle | Not yet validated |

## Automated test summary

| Component | Level | Result |
|---|---|---|
| Gateway auth (identity mapping, redirects, sessions, CSRF, origin, logout) | Unit | Passing |
| Gateway resources (diff, protected paths, redaction, allowlist) | Unit | Passing |
| Gateway against a real API server (envtest 1.35, Beskar7 v0.14.0 CRDs): gateway identity has no direct read access; RBAC decided under impersonation per namespace; `system:` identities refused; Secrets refused even when the user may read them; redaction on get and watch, marker restored on unrelated edits, edits of redacted values refused; protected paths (claims, finalizers, status, signed annotations, Cluster API labels) refused; stale resourceVersion aborted; dry run not persisted; watch add/modify/delete and denied namespaces; create with a claim refused; delete preconditions (uid, resourceVersion) | Integration | Passing (`make gateway-integration`, CI job `gateway-integration`) |
