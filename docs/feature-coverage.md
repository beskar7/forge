# Feature coverage

This document measures how much of Beskar7 functionality Forge covers. It lists every Beskar7 kind, every writable spec field, the read-only status Forge displays, the annotations Forge handles, and the operator lifecycle actions. For each item it records what the gateway, the frontend and the lab validation cover.

## Baseline

| Item | Value |
|---|---|
| Analysed Beskar7 revision (authoritative) | `v0.16.0`, commit `e1b37f4`, 2026-12-16. Fields, condition reasons, manager flags, chart values, metrics and RBAC were compared with v0.15.1, which was compared with v0.14.0 |
| Latest Beskar7 release | `v0.17.0` (`29a6641`, 2026-12-27), whose changes since v0.16.1 were compared and are marked v0.17.0 here |
| Local Beskar7 checkout | `f1a7e2a`, detached HEAD (about v0.10.2 plus 7 unreleased commits); older than the target, used only for the "Since" column |
| Lab Beskar7 version | `v0.17.0` as of 2026-12-27, `v0.16.1` from 2026-12-22, `v0.16.0` from 2026-12-19, `v0.15.1` from 2026-12-12, before that `v0.14.0` (runs with `--enable-host-pools` since 2026-12-11). Each lab check in [validation.md](validation.md) names its version |
| API group / version | `infrastructure.cluster.x-k8s.io/v1beta2`, the only served and storage version |
| Field source of truth | `config/crd/bases/*.yaml` in the Beskar7 tree at `v0.16.0` |
| Document date | 2026-12-20 |

### Status legend

| Status | Meaning |
|---|---|
| Not started | No code exists, and none is planned for this release. |
| Implemented | Code exists. Not covered by automated tests. |
| Implemented (unit-tested) | Code exists and is covered by unit tests. No integration or end-to-end tests. |
| Tested | Covered by integration or end-to-end tests against a real API server. |
| Lab-validated | Exercised against the lab management cluster with real or emulated BMCs, with recorded evidence. |
| Deliberately omitted (reason) | Forge will not offer this. The reason is given. |
| Not validated | No lab run has covered this yet. |

### Current state, all kinds

- Gateway: the generic `ResourceService` (List, Get, Watch, Create, Update as a JSON Patch with a leading `resourceVersion` test, Delete with UID and resourceVersion preconditions, protected-path enforcement, redaction) is unit-tested, integration-tested against a real API server (envtest, `gateway/test/integration`: impersonation, RBAC refusals, every write path, watches, audit) and exercised by the browser suite (`test/browser`, Chromium, Firefox and WebKit). Gateway status for allowlisted kinds is therefore "Tested" for generic CRUD.
- Frontend: PhysicalHost (list, detail, registration, credential rotation, pool membership, YAML edit), PhysicalHostPool (list, detail, create, YAML edit, delete), Beskar7Machine (list, detail, read-only YAML, release guidance and ownerless delete) Beskar7MachineTemplate (list, detail, create, clone to edit, delete when unused), and Cluster (list, and a read-only detail page with the Beskar7Cluster, control plane, and machine tree down to Beskar7 machines and hosts; M5a). Other kinds are shown only where those pages need them.
- Schema-derived Form tab (M6b, ADR-0015) on PhysicalHost and PhysicalHostPool pages: edits spec from the schema the cluster publishes, with schema validation, Forge wording and warnings, controller-owned fields read-only, then the same dry-run diff and apply as YAML.
- YAML workspace (`/workspace`, M6a, ADR-0014): multi-document YAML pasted, read from a local file, or loaded from the cluster for one kind and namespace; every document reviewed as a server-side dry run against the live object with a diff; applied in file order, stopping at the first failure. Covers every kind the gateway allows writes to, except that Secrets are refused and Beskar7Machine, template and Cluster objects can be created but not updated in place (same policy as their pages).
- Lab: registration and credential rotation (scenario A), guided provisioning to a Ready node (scenario D), component configuration (scenario E), and the whole host lifecycle through the console, from wipe through claim, install, failure, recovery, release and force release (M8e, [validation.md](validation.md#lifecycle-run-m8e)). All on VMs with emulated BMCs; draining a node, BMC outages and physical hardware are not validated.

## Summary counts

Writable spec fields, counted as one row per field in the field tables below. `metadata` and labels are counted separately in the annotations and labels table.

| Kind | Fields | Form-covered | YAML-covered | Protected (controller-owned) | Omitted from forms | Not editable in forms yet |
|---|---|---|---|---|---|---|
| PhysicalHost | 12 | 8 (host Form tab, M6b) | 12 (host YAML tab) | 2 | 2 | 0 |
| PhysicalHostPool | 3 | 3 (pool Form tab, M6b; create form covers 2) | 3 (pool YAML tab) | 0 | 0 | 0 |
| Beskar7Machine | 15 | 0 | 0 editable; 15 visible read-only (machine YAML tab, by Forge policy) | 1 | 14 (created by Cluster API from templates) | 0 |
| Beskar7MachineTemplate | 17 | 13 (create and clone form) | 0 editable; 17 visible read-only (template YAML tab, by Forge policy: clone to edit) | 1 (providerID, gateway path) | 0 | 3 (template labels, annotations and set-based selector rules: copied unchanged on clone, not editable) |
| Beskar7Cluster | 3 | 2 (guided provisioning sets the endpoint on create) | 3 (YAML workspace: create and update with dry-run diff) | 0 | 1 (`setNodeProviderID`: YAML only) | 0 |
| Beskar7ClusterTemplate | 5 | 0 | 5 (YAML workspace: create only; not updated in place, by Forge policy) | 0 | 5 (no page: used only through ClusterClass) | 0 |
| **Total** | **55** | **26** | **18 editable; 5 create-only (Beskar7ClusterTemplate); Beskar7Machine 15 and Beskar7MachineTemplate 17 read-only** | **4** | **22** | **3** |

"Form-covered" means editable in a form: the schema-derived Form tab (ADR-0015) on hosts and pools, or a dedicated create form. Controller-owned fields appear in the Form tab read-only and count as protected, not form-covered.

"YAML-covered" means the field is visible and, unless protected, editable in the YAML editor (edit, server-side dry-run diff, apply). Protected fields are visible and rejected on edit by the gateway.

## Capability classification

| Capability | Classification | Beskar7 mechanism | Forge plan |
|---|---|---|---|
| Host enrolment (BMC Secret plus PhysicalHost) | Supported and available | `PhysicalHost.spec.redfishConnection`, Secret with `username`/`password` and `bmc-addresses` annotation | Implemented: registration wizard (`/hosts/register`) with the write-only credentials service (ADR-0012) |
| Host inventory (Redfish summary) | Read-only | `status.hardwareDetails`, `status.observedPowerState`, `status.addresses` | Host detail view |
| Host inventory (inspector report) | Read-only | `status.inspectionReport`, written after a claim, or from v0.16.0 by an inspection before one; dropped when a wipe starts | Host hardware tab |
| Inspection during a claim | Supported and available | Automatic on every claim (signed `inspection-request` annotation) | Display phase and timestamps only |
| Inspection of an unclaimed host (onboarding) | Supported and available from v0.16.0 | A new `spec.inspection.request` on an `Available`, unclaimed PhysicalHost | Implemented: Inspect now on the host page (ADR-0025), offered when capability `beskar7.reinspect` is available or unknown. An edit that starts a run is warned about |
| Automatic inspection (onboarding policy) | Supported and available from v0.17.0 | `spec.inspection.policy: OnRegistration` | Implemented: turned on and off on the host page, or set at registration (ADR-0025); offered when capability `beskar7.inspection-policy` is available or unknown |
| Pre-boot hooks | Supported from v0.17.0 | Annotations set and removed by other controllers | Read-only: the host page names the owners. Not removed from the console, except as YAML with a warning |
| Host pools (`PhysicalHostPool`) | Supported behind a feature gate | Manager flag `--enable-host-pools` (Helm `hostPools.enabled`) plus pool ClusterRole; v0.14.0+ | CRUD when the kind is served; capability `beskar7.hostpools` |
| Pool membership | Supported behind a feature gate | Label `pool.beskar7.infrastructure.cluster.x-k8s.io/<pool>` on PhysicalHost | Label editor on host; warns when the label makes Beskar7 wipe the host, as do the Form tab, the YAML tab and the workspace for any edit that does |
| Disk cleaning on release | Dependent on external infrastructure | `spec.cleaning.mode: Metadata` plus manager `--cleaning-image-url` (inspector image) | Form field; warn when not configured (`HostCleaned=False/CleaningNotConfigured`) |
| Cleaning retry | Supported and available | New value in `spec.cleaning.request` while held in Error | Dedicated confirmation workflow |
| Secure erase | Unsupported | Metadata wipe only (first and last 8 MiB of each disk and partition) | Unavailable, capability `beskar7.secure-erase` reported unavailable |
| Power on, off, reset, cycle | Unsupported | Power is controller-owned; operator power annotation proposed in #388 | Unavailable, capability `beskar7.power` reported unavailable |
| Serial or graphical console | Unsupported | No console API in Beskar7 (ADR 0008) | Unavailable, `console.serial` and `console.graphical` reported unavailable |
| Maintenance mode / cordon | Unsupported | No maintenance state. `cluster.x-k8s.io/paused` on a PhysicalHost does not stop it being claimed | Unavailable; Forge will not present pause as maintenance |
| Pause reconciliation | Supported and available | `cluster.x-k8s.io/paused` annotation, or `Cluster.spec.paused` | Dedicated confirmation workflow, with the claim caveat shown |
| Force release (dead BMC) | Supported and available | `infrastructure.cluster.x-k8s.io/force-release: "true"` on Beskar7Machine, then delete | Dedicated dangerous-operation workflow (M7) |
| Network data per host | Dependent on external infrastructure | `spec.networkDataSecretRef`, Secret annotated `network-data-host` | Form field; Secret content managed outside Forge |
| Node providerID patching | Supported behind a feature gate | `Beskar7Cluster.spec.setNodeProviderID` plus manager `--enable-node-provider-id` | Form field with gate warning |
| Image digest from URL | Supported and available | `spec.targetImageDigestURL` (HTTPS), pinned in status | Form field (exactly one of digest or digest URL) |
| Failure domains | Read-only | `topology.kubernetes.io/zone` label on hosts, published in `Beskar7Cluster.status.failureDomains` | Display; label editable on host |
| PCI devices, GPUs and accelerators among them | Read-only, from Beskar7 v0.17 | `status.inspectionReport.pciDevices[]` with inspector v0.9.0 (the list needs contract v5.1 or later): IDs and class, no names, memory or health | Hardware tab of the host; required by machine templates (create and clone form) |
| RAID controller, TPM, sensor, PSU, SMART, BMC firmware inventory | Unsupported | Not reported by the inspector or Redfish client | Not displayed |
| Firmware / BIOS settings, RAID, boot mode | Unsupported | None (boot mode proposed in #389) | Unavailable |
| PXE boot service (MAC to host mapping) | Dependent on external infrastructure | Operator-supplied boot service; PhysicalHost has no MAC field | Out of scope |
| Remote console from Forge directly to BMCs | Unsupported | Would bypass Beskar7 credential model (ADR 0008) | Deliberately omitted |
| ClusterClass with Beskar7 templates | Experimental | `Beskar7ClusterTemplate` plus `Beskar7MachineTemplate`. v0.16.0 ships ClusterClasses for Kairos with k0s and k3s, which need cluster-api-provider-kairos v0.3.2 or later; Forge has not been checked with them | Read-only ClusterClass view |
| Admission validation beyond CRD/CEL | Unsupported (except Beskar7Cluster webhook) | Webhooks proposed in #394 | Server-side dry run before apply |
| Component health | Supported and available | Deployments and Pods of the Beskar7 and Cluster API controllers | Components tab of Diagnostics, read as the user; a notice for every user when no Beskar7 manager is available (ADR-0017) |
| Metrics | Supported and available (no Service shipped) | `beskar7_controller_*` on :8443 | Metrics tab of Diagnostics, from an existing Prometheus (ADR-0018). Without one Forge says so and shows no numbers |
| Controller logs | Supported and available | `pods/log` of the Beskar7 and Cluster API controllers | The newest lines of a controller Pod, or of its container before the last restart, cleaned of the forms of secrets Forge knows, for holders of the `logs` profile or the same right (ADR-0027). Not built yet: following a log live, and links from a host or a machine |
| Diagnostic export | Supported and available | None needed: Forge makes the file in the browser from what the user may read | Export in Diagnostics, and on the page of a host or a Beskar7 machine for that object and what belongs to it: versions, problems, objects, events and controller health as JSON, without known secrets, and with placeholders for names and addresses (ADR-0026) |

## Resource sections

Common to all Beskar7 kinds: group `infrastructure.cluster.x-k8s.io`, version `v1beta2`, category `cluster-api`, Beskar7 has no generic feature-gate mechanism (gates are manager flags). Source paths are relative to the Beskar7 tree root.

### PhysicalHost

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `PhysicalHost`, Namespaced, short name `ph`, status subresource |
| Source | `api/v1beta2/physicalhost_types.go`, `physicalhost_cleaning_types.go`, `physicalhost_inspection_types.go`, `physicalhost_inspector_types.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_physicalhosts.yaml`; controller `controllers/physicalhost_controller.go`, `physicalhost_state.go`, `physicalhost_cleaning.go`, `physicalhost_callbacks.go` |
| Supported operations | get, list, watch, create, update (patch), delete |
| Required RBAC verbs | Read: get, list, watch on `physicalhosts`. Write: create, patch, update, delete. Never `physicalhosts/status`. Writing a PhysicalHost chooses the BMC address, inspector URL and network data: treat as admin-level. |
| Feature gates | None for the kind. `spec.cleaning.mode: Metadata` needs `--cleaning-image-url`. Pool labels need `--enable-host-pools`. |
| Safety implications | Delete removes the finalizer at once, does no power-off and no wipe, and is allowed while claimed. `consumerRef` and `consumerPool` record claims; editing them bypasses claim safety. Setting `cleaning.mode: Disabled` while Cleaning or in Error makes the host Available unwiped. No admission webhook; most errors appear only as conditions. |
| Forge frontend status | Implemented: list, detail (summary with the current run's steps for a claimed host and any cleaning run, from the host's own timestamps and conditions, hardware, conditions, events), registration with write-only BMC credentials, credential rotation, pool membership labels, YAML view and edit with server-side dry-run diff (M3, M4), operations: delete, retry or skip cleaning, pause and resume (M7c, ADR-0019) |
| Gateway status | Implemented (unit-tested): generic CRUD; protected paths `/spec/consumerRef`, `/spec/consumerPool` plus signed annotations |
| Automated tests | Gateway unit tests (`TestKindProtectedPaths`, `TestProtectedChanges`, `TestRedact`). Frontend unit tests for the host pages, registration, rotation and membership. |
| Lab validation | Registration and credential rotation emulator-validated (scenario A), over plain HTTP and over TLS with a CA bundle or without verification |
| Known limitations | A CA bundle added after registration needs the `bmc-ca-secret` annotation set on the credentials Secret with kubectl. No MAC or boot NIC field. Exactly one ComputerSystem per BMC. No IPv6 literal in `address`. `status.addresses` often empty on real BMCs and sushy. No `status.observedGeneration`; only `conditions[].observedGeneration`. Inspector report exists only after a claim or, from v0.16.0, an inspection before one, and is dropped by a wipe. |

#### PhysicalHost writable spec fields

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.redfishConnection.address` | string | Required. Pattern `^(https?://)[a-zA-Z0-9.-]+(:[0-9]+)?(/.*)?$`. Host must be listed in the credentials Secret's `bmc-addresses` annotation; `http://` also needs `bmc-insecure-transport: "true"` | v0.4 or earlier | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable |
| `spec.redfishConnection.credentialsSecretRef` | string | Required, minLength 1. Secret in the same namespace with keys `username`, `password` | v0.4 or earlier | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable (Secret created through the write-only credentials workflow, planned) |
| `spec.redfishConnection.insecureSkipVerify` | boolean | Default `false`. Needs `bmc-insecure-transport: "true"` on the Secret. Conflicts with `caBundleSecretRef` (rejected at reconcile, `InsecureCABundleConflict`, not at admission) | v0.4 or earlier | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable; the Form tab warns when it is set |
| `spec.redfishConnection.caBundleSecretRef` | string | Optional. Secret with `ca.crt` (preferred) or `tls.crt`; credentials Secret must carry `bmc-ca-secret` naming it | v0.5 or earlier | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable |
| `spec.consumerRef` | ObjectReference (`apiVersion`, `kind`, `name`, `namespace`, `uid`, `resourceVersion`, `fieldPath`) | Written by the Beskar7Machine controller on claim, cleared on release | v0.4 or earlier | Shown read-only in the Form tab (controller-owned) | Visible in YAML; edits refused by the gateway | protected-controller-owned |
| `spec.networkDataSecretRef` | string | maxLength 253, DNS-1123 subdomain pattern. Secret key `networkData` (64 KiB max), annotated `network-data-host: <host>` | v0.11.0 | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable |
| `spec.cleaning.mode` | enum `Disabled` \| `Metadata` | Default `Disabled`. Applies at the next release. `Metadata` needs manager `--cleaning-image-url` | v0.12.0 | Schema form (host Form tab, M6b) | Supported (host YAML tab) | editable; the Form tab warns before `Disabled` while Cleaning or in Error |
| `spec.cleaning.request` | string | maxLength 253. Opaque retry token, acted on only while held in Error after a failed cleaning run | v0.12.0 | Schema form (host Form tab, M6b); retry on the Summary tab (Operations) | Supported (host YAML tab) | editable in YAML (not protected); Operations sets a new value for a retry |
| `spec.inspection.imageURL` | string | Required inside `spec.inspection`. Pattern `^https?://[^\s]+$` | v0.15.0 | Not in the Form tab; set by the Inspect now operation | Supported (host YAML tab) | editable; acted upon from v0.16.0 |
| `spec.inspection.policy` | string | Enum `OnDemand` (default), `OnRegistration` | v0.17.0 | Registration form; set by the automatic inspection operations. Not in the Form tab | Supported (host YAML tab) | editable; `OnRegistration` boots a free host without a request and keeps machines from claiming it until an inspection has reported, so the YAML tab and the workspace warn |
| `metadata.annotations[pre-boot.hook.beskar7.infrastructure.cluster.x-k8s.io/<owner>]` | annotation | One key per owner, value ignored. Holds every boot of the host | v0.17.0 | Not in the Form tab | Supported (host YAML tab) | editable; a warning before the last one is removed while a boot waits |
| `spec.inspection.request` | string | maxLength 253 | v0.15.0 | Not in the Form tab; set by the Inspect now operation | Supported (host YAML tab) | editable; from v0.16.0 a new value boots an unclaimed host, so the YAML tab and the workspace warn |
| `spec.inspector.console[]` | []string, listType atomic | maxItems 4; items maxLength 32, pattern `^[A-Za-z][A-Za-z0-9]{0,15}(,[0-9]{1,7}([noe][5-8]?r?)?)?$`. Kernel consoles of the inspector's boot, in order | v0.15.0 | Schema form (host Form tab) | Supported (host YAML tab) | editable |
| `spec.consumerPool` | string | maxLength 63, DNS subdomain pattern. Set and cleared together with `consumerRef` | v0.14.0 | Shown read-only in the Form tab (controller-owned) | Visible in YAML; edits refused by the gateway | protected-controller-owned |

There are no CEL rules and no immutable fields on PhysicalHost. `spec` itself is optional in the schema; `redfishConnection` is required within it.

#### PhysicalHost read-only status

| JSON path | Meaning | Forge display |
|---|---|---|
| `status.state` | `""`, `Available`, `InUse`, `Inspecting`, `Deploying`, `Ready`, `Error`, `Cleaning`, `Onboarding` (entered from v0.16.0). `Unknown`, `Enrolling` defined, never written. Free string in the CRD (no enum). | List column, detail header badge |
| `status.ready` | True in Available/InUse | List column |
| `status.observedPowerState` | Last Redfish power state | List column, detail header |
| `status.errorMessage` | Last error; prefixes are meaningful (`inspector reported deploy failure:`, `inspector reported clean failure:`, `Inspection timed out`, `BMC unreachable`) | Detail error banner (sanitized) |
| `status.hardwareDetails.{manufacturer,model,serialNumber}` | From Redfish `Systems[0]` | Detail summary |
| `status.hardwareDetails.status.{health,healthRollup,state}` | Redfish system status | Detail summary, health badge |
| `status.addresses[].{type,address}` | From Redfish EthernetInterfaces; empty from v0.17.0 | Host page, when there are any |
| `status.inspectionReport.timestamp` | When the report was accepted (required in the object) | List column "Inspected", hardware tab |
| `status.inspectionReport.{manufacturer,model,serialNumber,bootModeDetected,firmwareVersion}` | Inspector-reported identity and firmware | Hardware tab |
| `status.inspectionReport.cpus[].{id,vendor,model,cores,threads,frequency}` | One entry per package | Hardware tab |
| `status.inspectionReport.memory[].{id,type,capacity,speed}` | One entry per DIMM | Hardware tab |
| `status.inspectionReport.disks[].{name,model,sizeGB,type,serialNumber}` | Disks | Hardware tab |
| `status.inspectionReport.nics[].{name,macAddress,driver,speed,ipAddresses[]}` | NICs | Hardware tab |
| `status.inspectionReport.{contractVersion,systemUUID,bootMACAddress,targetDisk}` | Contract v4.5 fields, recorded from v0.15.0 | Hardware tab, "-" when not reported |
| `status.inspectionPhase` | `Booting`, `Complete`, `Timeout` written; others defined, unused | Provisioning timeline |
| `status.inspectionTimestamp` | Claim inspection start | Provisioning timeline |
| `status.deployingTimestamp` | Inspecting to Deploying edge | Provisioning timeline |
| `status.cleaning.{observedRequest,startedAt}` | Cleaning run state | Cleaning panel |
| `status.inspection.{phase,observedRequest,startedAt,completedAt,message,runID}` | Onboarding run state (written from v0.16.0) | Inspection step on the host page; `runID` in YAML only |
| `status.inspectionReport.{pciDevices[],pciDevicesError}` | PCI functions the inspector found, and why the list was discarded (written from v0.17.0 with inspector v0.9.0) | Hardware tab: searchable list, or why there is none |
| `status.bootstrap.{url,issuedAt,expiresAt,bootNonceExpiresAt,bootNonceConsumedAt}` | Bootstrap endpoint and token lifetime | Provisioning panel |
| `status.bootstrap.{tokenHash,bootNonceHash,bootNonceConsumedHash,bootNonceConsumedClientHash}` | Hash mirrors, informational | Advanced section only |
| `status.conditions[]` | `RedfishConnectionReady`, `HostAvailable`, `HostInspected`, `NetworkDataReady`, `HostCleaned`, `HardwareInventoried` (set from v0.16.0), `InspectorBooted` and `InstalledOSBooted` (from v0.17.0); maxItems 32 | Conditions table (messages sanitized) |

### PhysicalHostPool

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `PhysicalHostPool`, **Cluster-scoped**, short name `php`, status subresource |
| Source | `api/v1beta2/physicalhostpool_types.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_physicalhostpools.yaml`; controller `controllers/host_pool.go`; RBAC `config/host-pools/host_pool_role.yaml` |
| Supported operations | get, list, watch, create, update (patch), delete |
| Required RBAC verbs | ClusterRole: get, list, watch; create, patch, update, delete for operators. `namespaces` get, list to show grants. |
| Feature gates | `--enable-host-pools` (Helm `hostPools.enabled`). Without it the CRD may be served but no controller acts; `poolRef` machines wait with `PoolNotAvailable`. On in the lab since 2026-12-11. |
| Safety implications | Not a tenant isolation boundary. Revoking a grant releases nothing (`PoolGrantRevoked`). Deletion waits on finalizer `physicalhostpool.infrastructure.cluster.x-k8s.io` until no host is claimed through the pool. Claims take only hosts whose last release ended in a wipe. |
| Forge frontend status | Implemented: pool list (`/pools`; counts, grant, `ClaimsValid`), detail (summary, members, with those in namespaces the pool ignores and free ones that were not wiped marked; read in the only host namespace when listing all is refused, conditions, YAML view and edit with dry-run diff), create form (`/pools/new`; dry run first; granting every namespace must be chosen explicitly), delete with typed-name confirmation pinned to uid and resourceVersion, showing the claimed count and finalizer behaviour. The console warns when the kind is not served, and when it is served but the controller runs without `--enable-host-pools` (capability `beskar7.hostpools` degraded) |
| Gateway status | Implemented (unit-tested): generic CRUD; no kind-specific protected paths. `GetCapabilities` reports `beskar7.hostpools` degraded when every Beskar7 manager container it can read (`command` and `args`) lacks `--enable-host-pools`; a value set through `$(VAR)` counts as on |
| Automated tests | Gateway unit tests (allowlist, flag detection). Frontend unit tests: form rules, selector summary, members, list, detail, delete, create |
| Lab validation | Console flows lab-checked (validation scenario C: degraded warning, create, detail, delete). With the flag on (2026-12-11): an empty pool was reconciled (finalizer, `ClaimsValid=True`, counts 0), shown live in Forge, and deleted cleanly. Members and claims through a pool lab-validated on 2026-12-12 against v0.15.1 (validation, lifecycle run) |
| Known limitations | Pool name max 63 characters (CEL on `metadata.name`). No pool metrics, no pool events. A host in two pools counts in both `available` totals. |

#### PhysicalHostPool writable spec fields

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.hostNamespaces[]` | []string, listType set | Required. minItems 1, maxItems 32; items maxLength 63, pattern `^[a-z0-9]([-a-z0-9]*[a-z0-9])?$` | v0.14.0 | Create form; pool Form tab (M6b) | Supported (pool YAML tab) | editable |
| `spec.namespaceSelector.matchLabels` | map[string]string | `namespaceSelector` required; `{}` selects every namespace | v0.14.0 | Create form (every namespace only by explicit choice, with warning); pool Form tab (M6b, warns when the selector is left empty) | Supported (pool YAML tab) | editable, with warning on empty selector |
| `spec.namespaceSelector.matchExpressions[].{key,operator,values[]}` | []LabelSelectorRequirement, listType atomic | `key`, `operator` required | v0.14.0 | Pool Form tab (M6b); not in the create form | Supported (pool YAML tab) | editable |

Object-level CEL: `self.metadata.name.size() <= 63`.

#### PhysicalHostPool read-only status

| JSON path | Meaning | Forge display |
|---|---|---|
| `status.members` | Labelled hosts in `hostNamespaces` | List column |
| `status.available` | Members claimable now (Available, unclaimed, wiped on release) | List column |
| `status.claimed` | Hosts whose `spec.consumerPool` is this pool | List column |
| `status.conditions[]` | `ClaimsValid` (no maxItems) | Conditions table |

### Beskar7Machine

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `Beskar7Machine`, Namespaced, no short name, status subresource, CAPI contract label `cluster.x-k8s.io/v1beta2: v1beta2` |
| Source | `api/v1beta2/beskar7machine_types.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_beskar7machines.yaml`; controller `controllers/beskar7machine_controller.go`, `beskar7machine_host.go`, `beskar7machine_inspection.go`, `beskar7machine_provisioning.go`, `node_provider_id.go` |
| Supported operations | get, list, watch; create (normally done by CAPI from a template); update; delete (with a Cluster API owner: powers the claimed host off and releases it, unless `force-release` skips the power-off or a clusterctl move leaves it claimed; without an owner the controller does not act on it) |
| Required RBAC verbs | Read: get, list, watch. Release: delete. Annotate for force release: patch. |
| Feature gates | `poolRef` needs `--enable-host-pools`. `NodeProviderIDReady` needs `--enable-node-provider-id`. |
| Safety implications | Deleting a machine Cluster API manages powers the host off and releases it (cleaning follows if configured); `force-release` skips the power-off and `clusterctl` move leaves the host claimed. Deleting the infrastructure machine directly bypasses Cluster API, so Forge releases through Cluster API instead. An ownerless machine is never reconciled, so a Beskar7 finalizer left on it holds its deletion. Spec edits during provisioning are not guarded by Beskar7. Terminal failures are not retryable in place. |
| Forge frontend status | Implemented: list (`/machines`; phase with the failure reason, cluster, host link, pool, image, filters) and detail (lifecycle, owner Machine, claimed host (the providerID host, else a consumerRef match in the machine's namespace following the controller's pool rule; shown as unknown when hosts cannot be listed), pool, addresses, image and pinned digest, host requirements, conditions, read-only YAML, and provisioning steps (M5b): host claimed, bootstrap data, inspection, hardware check, image written, machine ready, node provider ID when reported, release, each done, in progress, failed or not reached, with the time Beskar7 recorded (condition transitions, the host's inspection and deploying timestamps) and never an estimated one; a terminal failure is placed on the step its reason belongs to). Release: owned machines are released through Cluster API (no direct delete); ownerless machines can be deleted with a typed-name confirmation. The host page links its consumer to the machine page. Guided provisioning (`/clusters/provision`, ADR-0013) creates one with a `hostSelector` pinning the chosen host, and opens its page |
| Gateway status | Implemented (unit-tested): generic CRUD; protected path `/spec/providerID`; `force-release` and `release-power-off-requested-at` annotations protected. Not deleting Cluster API-managed machines is a console policy: the gateway still allows delete to users whose RBAC permits it |
| Automated tests | Gateway unit tests. Frontend unit tests: view helpers (providerID, managing owner incl. MachineSet and control plane, claimed host with the pool rule, release plan, failure vs progress), list, detail, read-only YAML and its guards, owned vs ownerless release, typed delete, other finalizers, withdrawal when the machine gains an owner or starts deleting, a delete still running across navigation, denied host list, denied and refused deletes |
| Lab validation | Console only, lab-checked on 2026-12-11: an ownerless Beskar7Machine in a `forge-` namespace (inert: the controller waits for an owner) was listed, shown, kept read-only in YAML, and deleted through the confirmation. Machines owned by Cluster API, and real releases, are not validated (no CAPI clusters in the lab) |
| Known limitations | No `failureReason`/`failureMessage`; terminal failure is `phase=Failed` plus condition reason. No events emitted; UI relies on conditions. |

#### Beskar7Machine writable spec fields

Spec-level CEL: `has(self.targetImageDigest) != has(self.targetImageDigestURL)` (exactly one). Machine-only CEL on `spec`: `has(self.poolRef) == has(oldSelf.poolRef)` and `!has(self.poolRef) || !has(oldSelf.poolRef) || self.poolRef == oldSelf.poolRef`.

Forge treats a Beskar7Machine spec as immutable after create, following the Cluster API convention for infrastructure machines. Beskar7 enforces immutability only for `poolRef`, and the gateway enforces only `providerID`; changes go through the template and a rollout.

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.providerID` | string | minLength 1, maxLength 512. Written by the controller at Ready: `b7://<host-ns>/<host-name>` | v0.4 or earlier | Deliberately omitted (controller-owned) | Read-only (machine YAML tab) | protected-controller-owned |
| `spec.inspectionImageURL` | string | Required. Pattern `^https?://[^\s]+$` | v0.4 or earlier | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.targetImageURL` | string | Required. Pattern `^https?://[^\s]+$`. Kairos whole-disk raw image | v0.4 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.targetImageLayout` | string | Enum `Kairos` (default when unset), `Generic`. Immutable (CEL) | v0.16.0 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.targetImageDigest` | string | Pattern `^sha256:[a-f0-9]{64}$`. Exactly one of digest or digest URL | v0.4 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.targetImageDigestURL` | string | Pattern `^https://[^\s]+$`, maxLength 2048. Resolved once before claim, pinned in status | v0.10.1 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.targetDisk` | string | Pattern `^[A-Za-z0-9._:/+-]+$`. Kernel name, or a `/dev/disk/by-id` or `by-path` link with inspector v0.9.0 | v0.4.x | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.staticIP` | string | Pattern `<ip>::[<gw>]:<mask>[:<dns>]` (see CRD). Multi-NIC host needs BOOTIF | contract v3 (v0.10 or earlier) | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hardwareRequirements.matchAt` | enum `Inspection` \| `Claim` | Default `Inspection`. `Claim` never matches hosts with cleaning `Metadata` | v0.11.0 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hardwareRequirements.pciDevices[].{vendorID,deviceID,classCode,minCount}` | list, maxItems 16 | At least one ID per entry; `minCount` required, minimum 1 | v0.17.0 | Not planned (machines are created by Cluster API from templates) | Read-only (machine page and YAML tab) | immutable after create (Forge policy) |
| `spec.hardwareRequirements.minCPUCores` | int32 | minimum 1. Sum of `cpus[].cores` | v0.4 or earlier | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hardwareRequirements.minMemoryGB` | int32 | minimum 1. Sum of DIMM capacities | v0.4 or earlier | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hardwareRequirements.minDiskGB` | int32 | minimum 1. Sum of all disks | v0.4 or earlier | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hostSelector.matchLabels` | map[string]string | ANDed with the failure-domain zone | v0.8.x | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.hostSelector.matchExpressions[].{key,operator,values[]}` | []LabelSelectorRequirement, listType atomic | `key`, `operator` required. Unparsable selector is terminal (`InvalidHostSelector`) | v0.8.x | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (Forge policy) |
| `spec.poolRef` | string | maxLength 63, DNS subdomain pattern. Cannot be added, removed or changed (CEL) | v0.14.0 | Not planned (machines are created by Cluster API from templates) | Read-only (machine YAML tab) | immutable after create (CEL-enforced) |

#### Beskar7Machine read-only status

| JSON path | Meaning | Forge display |
|---|---|---|
| `status.ready` | Provisioned | List, detail header |
| `status.initialization.provisioned` | CAPI v1beta2 contract flag | Detail header |
| `status.phase` | `Pending`, `Inspecting`, `Provisioning`, `Provisioned`, `Failed` (free string in the CRD) | List column, badge |
| `status.addresses[].{type,address}` | Copied from the host at Ready; empty from v0.17.0 | Machine page, when there are any |
| `status.targetImageDigest` | Digest pinned from `targetImageDigestURL` | Image section |
| `status.targetImageDigestURL` | URL the digest was resolved from | Image section |
| `status.conditions[]` | `Ready`, `Paused`, `InfrastructureReady`, `PhysicalHostAssociated`, `BootstrapDataReady`, `NodeProviderIDReady`, `PoolClaimValid`; maxItems 32 | Conditions table, terminal reasons highlighted |

### Beskar7MachineTemplate

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `Beskar7MachineTemplate`, Namespaced, short name `b7mt`, no status subresource, CAPI contract label |
| Source | `api/v1beta2/beskar7machinetemplate_types.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_beskar7machinetemplates.yaml`; no controller |
| Supported operations | get, list, watch, create, update, delete |
| Required RBAC verbs | Read: get, list, watch. Write: create, patch, update, delete. Deleting from Forge also needs list on MachineDeployments, MachineSets, KubeadmControlPlanes and ClusterClasses in the namespace (Forge offers delete only when it can check them all). |
| Feature gates | `poolRef` needs `--enable-host-pools` on the manager |
| Safety implications | In-place edits do not roll existing machines and cause drift. Deleting a template referenced by a MachineDeployment or control plane blocks scale-up. |
| Forge frontend status | Implemented: list (`/templates`; image, digest or digest URL, pool, host selector, machines made from it, shown only from a complete machine list) and detail (image, placement, hardware requirements, users, the machines Cluster API cloned from it, read-only YAML). Users found: MachineDeployments, MachineSets without a MachineDeployment owner, KubeadmControlPlanes and ClusterClasses in the template's namespace (v1beta2 and v1beta1 references); other control-plane kinds such as KairosControlPlane are not checked, so every delete requires an acknowledgement that no such control plane uses the template (naming the Cluster when one owns it). Create form, and clone to edit (`/templates/new?from=namespace/name`: prefilled under the next version name; template labels, annotations and set-based selector rules copied unchanged; the template object's own labels and annotations and providerID are not copied). Topology-managed templates are sent to the ClusterClass or Cluster topology instead of cloning. Delete: typed-name confirmation pinned to uid and the resourceVersion the operator confirmed (withdrawn on any change); offered only when every possible user could be listed and none names it; users are read again right before the delete and the delete is refused if any appear or cannot be read. A change in the moment between that check and the delete is not caught |
| Gateway status | Implemented (unit-tested): generic CRUD; protected path `/spec/template/spec/providerID`; protected annotations and labels also refused in `spec.template.metadata`. Blocking delete while a MachineDeployment or control plane uses the template is a console policy: the gateway allows the delete to anyone RBAC permits |
| Automated tests | Gateway unit tests (allowlist; protected annotations and labels in `spec.template.metadata` on create and update). Frontend unit tests: view helpers (row, machines by cloned-from annotation, users of every checked kind in v1beta2 and v1beta1 form, CRD-equivalent validation, clone round trips, next name near the length limit, one digest field), list, detail, read-only YAML, in-use block, no delete while users are unknown, typed delete, re-check before delete (new user, unreadable list), withdrawal on replacement and on modification with the confirmed version sent, Cluster owner acknowledgement, topology guidance, create with dry run, permission check per namespace, clone, clearing the clone source, refused create, missing clone source |
| Lab validation | Console only, lab-checked on 2026-12-11 in a `forge-` namespace: list, detail showing a MachineDeployment (0 replicas) as user with delete blocked, read-only YAML, clone to edit (next name, carried labels, changed minimum), dry run and create, typed delete of the clone. No machines were created |
| Known limitations | No status. Exactly-one-digest CEL applies at `spec.template.spec`. `poolRef` is mutable here. |

#### Beskar7MachineTemplate writable spec fields

Forge policy for template spec fields: immutable after create, edited by cloning to a new template and repointing the MachineDeployment or control plane (Cluster API convention; not enforced by Beskar7 or the gateway).

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.template.metadata.labels` | map[string]string | `metadata` minProperties 1. Copied onto generated machines | v0.8.0 | Copied unchanged on clone; not editable in Forge | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.metadata.annotations` | map[string]string | Copied onto generated machines | v0.8.0 | Copied unchanged on clone; not editable in Forge | Read-only (template YAML tab) | immutable after create (clone to edit); protected annotations rejected by the gateway (also for this embedded metadata) |
| `spec.template.spec.providerID` | string | minLength 1, maxLength 512 | v0.4 or earlier | Deliberately omitted (controller-written per machine; must not be templated; never copied on clone) | Read-only (template YAML tab) | protected-gateway-path |
| `spec.template.spec.inspectionImageURL` | string | Required. `^https?://[^\s]+$` | v0.4 or earlier | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.targetImageURL` | string | Required. `^https?://[^\s]+$` | v0.4 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hardwareRequirements.pciDevices[]` | list, maxItems 16 | As on the machine | v0.17.0 | Create and clone form | Read-only (template page and YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.targetImageLayout` | string | Enum `Kairos` (default when unset), `Generic`; mutable on the template | v0.16.0 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.targetImageDigest` | string | `^sha256:[a-f0-9]{64}$`; exactly one of digest or digest URL | v0.4 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.targetImageDigestURL` | string | `^https://[^\s]+$`, maxLength 2048 | v0.10.1 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.targetDisk` | string | `^[A-Za-z0-9._:/+-]+$`. As on the machine; the form refuses other `/dev/disk` links | v0.4.x | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.staticIP` | string | Static IP pattern (see CRD). Applied to each machine's provisioning environment (`beskar7.ip=`); a shared template gives every machine the same address, useful only with one replica | contract v3 (v0.10 or earlier) | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit), always with a warning that machines provisioning at the same time conflict (Forge does not know the replica count) |
| `spec.template.spec.hardwareRequirements.matchAt` | enum `Inspection` \| `Claim` | Default `Inspection` | v0.11.0 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hardwareRequirements.minCPUCores` | int32 | minimum 1 | v0.4 or earlier | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hardwareRequirements.minMemoryGB` | int32 | minimum 1 | v0.4 or earlier | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hardwareRequirements.minDiskGB` | int32 | minimum 1 | v0.4 or earlier | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hostSelector.matchLabels` | map[string]string | | v0.8.x | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.hostSelector.matchExpressions[].{key,operator,values[]}` | []LabelSelectorRequirement | `key`, `operator` required | v0.8.x | Copied unchanged on clone; not editable in Forge | Read-only (template YAML tab) | immutable after create (clone to edit) |
| `spec.template.spec.poolRef` | string | maxLength 63, DNS subdomain pattern; mutable on the template (no CEL) | v0.14.0 | Create and clone form | Read-only (template YAML tab) | immutable after create (clone to edit) |

No status fields.

### Beskar7Cluster

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `Beskar7Cluster`, Namespaced, no short name, status subresource, CAPI contract label |
| Source | `api/v1beta2/beskar7cluster_types.go`; webhook `api/v1beta2/webhooks/beskar7cluster_webhook.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_beskar7clusters.yaml`; controller `controllers/beskar7cluster_controller.go` |
| Supported operations | get, list, watch, create, update, delete |
| Required RBAC verbs | Read: get, list, watch. Write: create, patch, update, delete. |
| Feature gates | `setNodeProviderID` needs `--enable-node-provider-id`. Webhook needs `--enable-webhook=true` (chart default on). |
| Safety implications | Only kind with admission webhooks (`failurePolicy: Fail`): if the manager is down, updates including finalizer removal fail and namespaces can stick in Terminating. Changing the endpoint of a running cluster breaks node joins. |
| Forge frontend status | Read-only on the cluster page (ready, endpoint, setNodeProviderID, failure domains, conditions). Created with an endpoint by guided provisioning (`/clusters/provision`, ADR-0013). Created and updated through the YAML workspace with a dry-run diff. No Beskar7Cluster page or edit form |
| Gateway status | Tested: generic CRUD |
| Automated tests | Gateway unit and integration tests (allowlist, guided provisioning creates it). Frontend unit tests of its display on the cluster page (ready, endpoint, failure domains). Browser suite: cluster page |
| Lab validation | Created by guided provisioning (scenario D) |
| Known limitations | Endpoint is user-supplied, never discovered. Failure domains come only from hosts in the same namespace. No events. |

#### Beskar7Cluster writable spec fields

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.controlPlaneEndpoint.host` | string | minLength 1, maxLength 512; `controlPlaneEndpoint` minProperties 1. Webhook: IP literal or DNS-1123 subdomain; host and port both required when either is set | v0.2.0 or earlier | Guided provisioning (create) | YAML workspace | editable in YAML; not enforced immutable by Forge or upstream. Changing it on a running cluster breaks node joins |
| `spec.controlPlaneEndpoint.port` | int32 | minimum 1, maximum 65535. Webhook default 6443 when host is set (no CRD default) | v0.2.0 or earlier | Guided provisioning (create) | YAML workspace | as host |
| `spec.setNodeProviderID` | boolean | Optional, default false (Go zero value; no CRD default) | v0.12.0 | Not offered | YAML workspace | editable; the Configuration page explains the manager flag it needs |

#### Beskar7Cluster read-only status

| JSON path | Meaning | Forge display |
|---|---|---|
| `status.ready` | True when an endpoint is in effect (boolean; printer column declares `string`) | List column |
| `status.initialization.provisioned` | CAPI contract flag | Detail header |
| `status.controlPlaneEndpoint.{host,port}` | Endpoint in effect (`Cluster.spec.controlPlaneEndpoint` wins when valid) | List column "Endpoint", detail |
| `status.failureDomains[].{name,controlPlane,attributes}` | One per zone label value on same-namespace hosts; `controlPlane` always true | Failure domains section |
| `status.conditions[]` | `Ready`, `Paused`, `ControlPlaneEndpointReady`; maxItems 32 | Conditions table |

### Beskar7ClusterTemplate

| Item | Value |
|---|---|
| GVK / scope | `infrastructure.cluster.x-k8s.io/v1beta2`, `Beskar7ClusterTemplate`, Namespaced, short name `b7ct`, no status subresource, CAPI contract label |
| Source | `api/v1beta2/beskar7clustertemplate_types.go`; CRD `config/crd/bases/infrastructure.cluster.x-k8s.io_beskar7clustertemplates.yaml`; no controller; manager has no RBAC on it |
| Supported operations | get, list, watch, create, update, delete |
| Required RBAC verbs | Read: get, list, watch. Write: create, patch, update, delete. |
| Feature gates | None |
| Safety implications | Used only through ClusterClass. A templated `controlPlaneEndpoint` would give every cluster the same endpoint. |
| Forge frontend status | No page. Created through the YAML workspace with a dry-run diff; updates in place are refused by Forge policy (create a new template and point the ClusterClass at it) |
| Gateway status | Tested: generic CRUD; protected annotations and labels also refused in `spec.template.metadata` |
| Automated tests | Gateway unit tests (allowlist, template metadata). The workspace's update refusal is unit-tested with a Beskar7MachineTemplate; this kind goes through the same policy table without a test of its own. |
| Lab validation | Not validated |
| Known limitations | A ClusterClass with KairosControlPlane needs cluster-api-provider-kairos v0.3.2 or later. No status. |

#### Beskar7ClusterTemplate writable spec fields

| JSON path | Type | Constraints / immutability | Since | Form coverage | YAML coverage | Forge policy |
|---|---|---|---|---|---|---|
| `spec.template.metadata.labels` | map[string]string | `metadata` minProperties 1 | v0.7.0 | Not offered | YAML workspace (create) | immutable after create (Forge policy: create a new template) |
| `spec.template.metadata.annotations` | map[string]string | | v0.7.0 | Not offered | YAML workspace (create) | immutable after create (Forge policy: create a new template) |
| `spec.template.spec.controlPlaneEndpoint.host` | string | minLength 1, maxLength 512 | v0.7.0 | Deliberately omitted (must not be templated) | YAML workspace (create); Forge does not warn | omitted: per-cluster value |
| `spec.template.spec.controlPlaneEndpoint.port` | int32 | 1 to 65535 | v0.7.0 | Deliberately omitted (must not be templated) | YAML workspace (create); Forge does not warn | omitted: per-cluster value |
| `spec.template.spec.setNodeProviderID` | boolean | | v0.12.0 | Not offered | YAML workspace (create) | immutable after create (Forge policy: create a new template) |

No status fields.

### Cluster API and core kinds

These kinds are defined outside Beskar7 (Cluster API v1.13.x, contract v1beta2; Kubernetes core). Forge does not provide field-level forms for them in the current plan, except the lifecycle actions listed below. Frontend status is Not started and lab is Not validated for all.

| Kind | GVK / scope | Source | Gateway verbs | Required RBAC verbs | Feature gates | Safety implications | Gateway status | Known limitations |
|---|---|---|---|---|---|---|---|---|
| Cluster | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch, create, update, delete | get, list, watch; patch for pause and scale-related edits; delete | None | Delete cascades to all machines and releases hosts. `spec.paused` stops Beskar7 reconciliation. | Implemented (unit-tested) | Frontend: list (`/clusters`, all providers, Beskar7 filter) and detail with pause, resume and scaling (ADR-0020) (`/clusters/:namespace/:name`): infrastructure, control plane (KubeadmControlPlane and KairosControlPlane read; other kinds named only), MachineDeployments, MachineSets, Machines with their Beskar7 machines and hosts, failure domains, conditions, read-only YAML. The page watches the Cluster (a fourth watch beside the shell's hosts, machines and clusters); related objects are read once and on Refresh. Lists that fail or are cut off are named, and machines they would have shown are marked "Not read". No create, YAML edit or delete yet. Pause, scaling and Machine deletion lab-checked without a claimed host (docs/validation.md, scenario I); not with a workload cluster |
| Machine | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch, delete (generic; delete refused for machines a control plane manages, ADR-0020); create only through `ProvisionNode` (ADR-0013) | get, list, watch, delete; create for guided provisioning | None | Deleting one releases its host | Implemented (unit- and envtest-tested): read and delete generic, create in the guided flow | Delete from the machine page |
| MachineSet | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch | get, list, watch | None | Read-only in Forge | Implemented (unit-tested), read-only | |
| MachineDeployment | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch, create, update, delete | get, list, watch, patch (scale, template ref) | None | Scale-down releases hosts | Implemented (unit-tested) | No `scale` subresource use; replicas via patch |
| MachineHealthCheck | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch, create, update, delete | get, list, watch, create, patch, delete | None | Remediation deletes machines and so releases hosts | Implemented (unit-tested) | Not in `GetCapabilities` kind checks (gap) |
| ClusterClass | `cluster.x-k8s.io/v1beta2`, Namespaced | Cluster API core | get, list, watch | get, list, watch | CAPI ClusterTopology | Read-only in Forge | Implemented (unit-tested), read-only | Experimental with Beskar7 (see classification) |
| KubeadmControlPlane | `controlplane.cluster.x-k8s.io/v1beta2`, Namespaced | CAPI kubeadm control plane provider | get, list, watch | get, list, watch | None | Read-only in Forge | Implemented (unit-tested), read-only | Stock kubeadm does not work with Beskar7 images (#330); lab uses k0s/Kairos providers. Reported unavailable when not served. |
| KairosControlPlane | `controlplane.cluster.x-k8s.io/v1beta2`, Namespaced | cluster-api-provider-kairos | get, list, watch | get, list, watch | None | Read-only in Forge | Implemented (unit-tested), read-only | Shown on the cluster page (replicas, version, distribution, machine template) and counted as a template user (`spec.machineTemplate.infrastructureRef`). Capability `kairos.controlplanes`. Its `spec.kairosConfigTemplate` is a reference only |
| KairosConfig, KairosConfigTemplate | `bootstrap.cluster.x-k8s.io/v1beta2`, Namespaced | cluster-api-provider-kairos | none (not allowlisted) | none | None | Can hold join tokens (`token`, `k3sToken`, `workerToken`) and the default user's password (`userPassword`) inline, readable by anyone who can read the object | Deliberately not allowlisted | Shown nowhere. Allowlisting would need redaction of those fields first |
| KubeadmConfig, KubeadmConfigTemplate | `bootstrap.cluster.x-k8s.io/v1beta2`, Namespaced | CAPI kubeadm bootstrap provider | get, list, watch | get, list, watch | None | Read-only | Implemented (unit-tested), read-only | Not in `GetCapabilities` |
| Event | `v1` and `events.k8s.io/v1`, Namespaced | Kubernetes core | get, list, watch | get, list, watch on `events` (both groups) | None | Messages sanitized by the gateway | Implemented (unit-tested, lab-checked), read-only: on the host page, and live with search and type filter on the Diagnostics page | Only the PhysicalHost controller emits events (`events.k8s.io`) |
| Namespace | `v1`, Cluster-scoped | Kubernetes core | get, list | get, list | None | Used to show pool grants | Implemented (unit-tested), read-only | |
| Secret (BMC credentials, CA bundle, network data) | `v1`, Namespaced | Kubernetes core | none (not allowlisted) | create, patch in host namespaces through the write-only credentials service (ADR-0012); never get or list through Forge | None | Holds BMC passwords; `<host>-bootstrap-token` holds the plaintext bearer token and boot nonce | Deliberately omitted (never readable); the guided provisioning flow creates one bootstrap-data Secret it rendered itself (ADR-0013); write-only credentials workflow implemented (ADR-0012) | Required annotations: `bmc-addresses`, optional `bmc-insecure-transport`, `bmc-ca-secret`; label `clusterctl.cluster.x-k8s.io/move` for move |

## Annotations and labels

| Key | On | Owner | Forge policy |
|---|---|---|---|
| `infrastructure.cluster.x-k8s.io/inspection-request` | PhysicalHost | Beskar7Machine controller, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/inspection-request-binding` | PhysicalHost | Beskar7Machine controller (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/inspection-result-ref` | PhysicalHost | Callback handler, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/inspection-result-ref-binding` | PhysicalHost | Callback handler (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/provisioned-request` | PhysicalHost | Callback handler, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/provisioned-request-binding` | PhysicalHost | Callback handler (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/provision-failed-request` | PhysicalHost | Callback handler, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/provision-failed-request-binding` | PhysicalHost | Callback handler (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/cleaned-request` | PhysicalHost | Callback handler, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/cleaned-request-binding` | PhysicalHost | Callback handler (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/clean-failed-request` | PhysicalHost | Callback handler, HMAC-signed | protected, display only |
| `infrastructure.cluster.x-k8s.io/clean-failed-request-binding` | PhysicalHost | Callback handler (HMAC) | protected, value redacted |
| `infrastructure.cluster.x-k8s.io/release-power-off-requested-at` | Beskar7Machine | Beskar7Machine controller | protected, display only |
| `infrastructure.cluster.x-k8s.io/force-release` | Beskar7Machine | Operator | protected from ordinary editing; set only by the `ForceReleaseHost` call, on a machine being deleted (ADR-0019) |
| `infrastructure.cluster.x-k8s.io/bootstrap-url`, `bootstrap-token`, `boot-nonce` | PhysicalHost | Retired, removed by the controller | protected, value redacted |
| `beskar7.infrastructure.cluster.x-k8s.io/set-node-provider-id` | CAPI Cluster | Beskar7Cluster controller (mirror of `setNodeProviderID`) | protected |
| `cluster.x-k8s.io/paused` | PhysicalHost, Beskar7Machine, Beskar7Cluster | Operator | editable through the pause workflow, with the "does not prevent claims" warning on PhysicalHost |
| `clusterctl.cluster.x-k8s.io/*` (incl. `delete-for-move`) | Any | clusterctl | protected (prefix) |
| `kubectl.kubernetes.io/last-applied-configuration` | Any | kubectl | protected, value redacted |
| `beskar7.infrastructure.cluster.x-k8s.io/bmc-addresses` | BMC credentials Secret | Operator | set by the write-only credentials service from the registration form |
| `beskar7.infrastructure.cluster.x-k8s.io/bmc-insecure-transport` | BMC credentials Secret | Operator | set by the credentials service for http:// or unverified TLS; the form warns |
| `beskar7.infrastructure.cluster.x-k8s.io/bmc-ca-secret` | BMC credentials Secret | Operator | set by the credentials workflow |
| `beskar7.infrastructure.cluster.x-k8s.io/network-data-host`, `network-data-consumer` | Network-data Secret | Operator | Deliberately omitted (network-data Secrets managed outside Forge) |
| Label `pool.beskar7.infrastructure.cluster.x-k8s.io/<pool>` | PhysicalHost | Operator | editable (pool membership editor) |
| Label `topology.kubernetes.io/zone` | PhysicalHost | Operator | editable (failure domain) |
| Other labels | PhysicalHost | Operator | editable (used by `hostSelector`) |
| Labels `cluster.x-k8s.io/cluster-name`, `control-plane`, `set-name`, `deployment-name` | CAPI-managed objects | Cluster API | protected |
| Label `cluster.x-k8s.io/machine-name` | Beskar7Machine | Cluster API | protected |

Signed annotations carry a sibling `-binding` holding an HMAC-SHA256 keyed by the per-host bearer token. Forge cannot produce a valid binding and must not try; the gateway rejects any add, change or removal of these keys and of any `infrastructure.cluster.x-k8s.io/*-binding` key.

## Operator lifecycle actions

| Action | Beskar7 mechanism | Forge plan |
|---|---|---|
| Provision a single node | Beskar7's `examples/kairos-k3s-node.yaml`: bootstrap Secret, Beskar7Cluster, Cluster, Beskar7Machine, Machine | Guided form (`/clusters/provision`, implemented, ADR-0013): structured fields only; the gateway pins the chosen Available host (outside pools; a pin no Beskar7Machine selects any more is replaced) with `forge.beskar7.io/provision-target` set to a per-request value and a matching `hostSelector`, renders the Kairos cloud-config (SSH keys, no password; kubelet provider ID unless the image sets it), dry-runs all six writes for the review, then writes them in order (the bootstrap Secret before the Machine, since a missing Secret fails the machine terminally) and undoes the finished steps if one fails. VM-lab-validated (validation scenario D): a single node came up Ready with Beskar7's provider ID; the Machine stays Provisioned without a control-plane provider. Undo is integration-tested only; multi-node and physical hardware are not covered |
| Enrol host | Create BMC Secret (`username`, `password`, `bmc-addresses`), then create PhysicalHost | Registration wizard: dry runs, then write-only Secret, then PhysicalHost (implemented) |
| Rotate BMC credentials | Update the Secret; Secret watch triggers reconcile | Host page "Rotate credentials" form (username, password, confirmation): dry run, then `RotateBMCCredentials`; current values never read; only Forge-labelled Secrets; action disabled when patch on the Secret is denied (implemented) |
| Edit host BMC connection or cleaning mode | Patch `spec.redfishConnection.*`, `spec.cleaning.mode` | Host Form tab (M6b) and YAML tab, each with a dry-run diff; turning cleaning on warns when it starts a wipe (implemented, lab-validated in M8e) |
| Add or remove host from pool | Label `pool.beskar7.infrastructure.cluster.x-k8s.io/<pool>` | Host pools card on the host page (implemented): one Update per change, pinned to resourceVersion, touching only that label; warns when the pool ignores the host's namespace or does not exist, and shows labels neutrally when pools cannot be listed. Removing the pool a claim from another namespace was made through needs the pool name typed (PoolGrantRevoked); that write is pinned to the host as shown when the confirmation opened, and the confirmation is withdrawn if the claim changes. A claim from the host's own namespace does not depend on the pool, so removal is one click. Not lab-checked |
| Create, edit, delete pool | `PhysicalHostPool` CRUD; delete waits on finalizer | Create form, YAML edit with dry-run diff, delete confirmation showing the claimed count (implemented) |
| Release host | Delete the Beskar7Machine, or scale down MachineDeployment or control plane | Machine page (implemented): for a machine Cluster API manages (owned by a Machine, or by the MachineSet or control plane that created it), explains releasing through Cluster API, offers deleting the Cluster API Machine (ADR-0020) and no direct delete; for an unmanaged machine, typed-name delete pinned to uid and resourceVersion, warning when finalizers will hold the deletion and when a host still names it as consumer |
| Force release (dead BMC) | Annotate Beskar7Machine `infrastructure.cluster.x-k8s.io/force-release: "true"`; also honoured during a release | Machine page, only while the machine is being deleted: the operator states that the server is off and types the name; `ForceReleaseHost` call (implemented, ADR-0019) |
| Retry failed cleaning | New non-empty `spec.cleaning.request` while host is held in Error | Host page, Operations: confirmation, then one update (implemented, ADR-0019) |
| Skip failed cleaning | Set `spec.cleaning.mode: Disabled` while Cleaning or in Error (host becomes Available unwiped once its BMC answers; later releases are not wiped either) | Host page, Operations: typed-name confirmation that says both (implemented, ADR-0019) |
| Decommission host | Delete PhysicalHost (no power-off, no wipe, allowed while claimed) | Host page, Operations: typed-name confirmation. A claimed host is refused by the gateway unless the operator overrides it; the page links the machine to release first (implemented, ADR-0019) |
| Pause / resume reconciliation | `cluster.x-k8s.io/paused` annotation, or `Cluster.spec.paused` | PhysicalHost: host page, Operations, with the claim caveat (implemented, ADR-0019). Cluster: cluster page, Operations, through `spec.paused` (implemented, ADR-0020). Machine: not offered |
| Scale MachineDeployment | Patch `spec.replicas` | Cluster page, for deployments with a Beskar7 template: says what happens to servers; typed name to scale down (implemented, ADR-0020) |
| Retry terminally failed machine | Delete the Beskar7Machine/Machine; CAPI replaces it | Machine page: deletes the Cluster API Machine after its name is typed; refused for machines a control plane manages (implemented, ADR-0020) |
| Inspect an unclaimed host | New `spec.inspection.request` (v0.16.0) | Host page, Operations: confirmation that says the server is restarted and then forced off; typed name unless the server is known to be off (implemented, ADR-0025) |
| Automatic inspection on or off | `spec.inspection.policy` (v0.17.0) | Host page, Operations: confirmation that says whether the server is booted now and when machines can claim the host; typed name when a server that may be on is restarted (implemented, ADR-0025) |
| Power on / off / reset / cycle | None (#388 proposed) | Unavailable; upstream dependency #388 |
| Secure erase | None | Unavailable; upstream dependency (no issue) |
| Maintenance mode | None; pause does not prevent claims | Unavailable; upstream dependency (no issue). Workaround documented: label plus `hostSelector`, or pool membership |
| Remote console | None | Unavailable; upstream dependency (ADR 0008) |
| Firmware, BIOS, RAID, boot mode | None (#389 proposed for boot mode) | Unavailable; upstream dependency #389 |

## Known gaps in the gateway policy

| Gap | Effect | Status |
|---|---|---|
| `spec.inspection` on PhysicalHost is not blocked | From Beskar7 v0.16.0 a new request boots or restarts an unclaimed server | Accepted: the user may edit the host; the YAML tab and the workspace warn before applying. The gateway does not refuse it |

Closed on 2026-12-11: `Beskar7MachineTemplate.spec.template.spec.providerID` protected; `set-node-provider-id` annotation and `cluster.x-k8s.io/machine-name` label protected; MachineHealthCheck, KubeadmConfig and KubeadmConfigTemplate added to `GetCapabilities`.
