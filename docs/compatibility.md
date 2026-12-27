# Compatibility

Date: 2026-12-27. Field-level detail is in [feature-coverage.md](feature-coverage.md).

## Beskar7

| Beskar7 version | Status | Notes |
|---|---|---|
| v0.17.x | Supported target | All kinds. Forge warns about edits that boot a server through the inspection policy `OnRegistration` or by removing the last pre-boot hook, shows what a held boot waits for and the first boot that Beskar7 starts, does not offer hosts for guided provisioning that no machine can claim yet, keeps and shows `hardwareRequirements.pciDevices`, and has the new limit on inspections. The host page and the registration form set the policy (ADR-0025). Machine templates ask for PCI devices in the form, and the Hardware tab of a host lists the ones in its report. Install disks can be `/dev/disk/by-id` and `by-path` links, with inspector v0.9.0. Forge was compared with the final v0.17.0 (`29a6641`), its tests use that release's CRDs, and it was checked in the lab against its controller with inspector v0.9.0 ([scenario M](validation.md#scenario-status)). **Before an upgrade from v0.16**, read [Beskar7's upgrade notes](https://github.com/beskar7/beskar7/blob/v0.17.0/docs/upgrading.md#v0161-to-v0170-contract-v52-first-boot-started-by-beskar7): upgrade while no host is being provisioned, cleaned or inspected, because the default certificate changes, and check the size of your callback CA. From v0.17.0 a server that fails the hardware requirements keeps its disk; before, it could still be erased. |
| v0.16.x | Supported | All kinds. Beskar7 now acts on `spec.inspection`: a new request boots an unclaimed host into the inspector. The host page offers this as Inspect now (ADR-0025), and Forge warns about an edit that does it. The template form sets `targetImageLayout` to `Generic` for cloud images other than Kairos; an older Beskar7 refuses such a template. The configuration page has the new onboarding timeout. **Before an upgrade from v0.15**, remove `spec.inspection.request` from hosts that should not boot: v0.15 ignored it, and v0.16 acts on one it finds on an unclaimed host. Registration, credential rotation, inspection before a claim and an install of a `Generic` image were checked in the lab with v0.16.0. v0.16.1 changes no API, CRD or manager flag; a read-only check of the gateway against it passed in the lab ([scenario L](validation.md#scenario-status)). v0.16.1 asks for UEFI in the one-time network boot when the BMC reports a boot mode, and retries without it if the BMC refuses. That matters for servers whose BMC has Legacy stored; the lab's emulated BMC already used UEFI, so that case was not checked. Its Kairos ClusterClasses refuse a change of the control plane endpoint, once they are applied again. |
| v0.15.x | Supported | All kinds. Adds `spec.inspector.console`, which the host Form tab edits, and the v4.5 report fields, which the Hardware tab shows. The onboarding API (`spec.inspection`, `status.inspection`, the `Onboarding` state, the `HardwareInventoried` condition) is served but its controller does not act on it, so Forge offers no onboarding. Use v0.15.1: it fixes security advisories that affect every earlier release. v0.15.1 ran in the lab with `--enable-host-pools`. |
| v0.14.x | Supported | All kinds, including `PhysicalHostPool` (behind `--enable-host-pools`). Same manager flags as v0.15. The chart's network policy allows TCP 6443 only with `nodeProviderID.enabled` and while `nodeProviderID.apiServerPorts` lists it. Most lab checks up to 2026-12-12 ran on v0.14.0. |
| v0.13.0 | Works without `PhysicalHostPool` | Ran in the lab before its upgrade to v0.14.0. The pool kind is not served, so `beskar7.hostpools` is reported unavailable and pool views are hidden. `consumerPool` and `poolRef` are absent from the schema. |
| v0.12.x and older | Untested | Missing fields (`cleaning` before v0.12.0, `networkDataSecretRef` and `matchAt` before v0.11.0) are simply absent; Forge renders from the served OpenAPI schema. No guarantees. |

Forge reads the controller image tag from the Beskar7 manager Deployment (label `control-plane=controller-manager`) in the configured namespace and reports it in `GetCapabilities`.

## API group and version

- `infrastructure.cluster.x-k8s.io/v1beta2` only. It is the single served and storage version of every Beskar7 CRD, with no conversion webhook. Older Beskar7 API versions are not supported.

## Cluster API

- Cluster API v1.13.x, contract `v1beta2` (`cluster.x-k8s.io/v1beta2`). Beskar7 v0.16.0 is built against CAPI v1.13.9.
- The lab runs Cluster API core v1.12.2 (same `v1beta2` contract). Lab validation, including guided provisioning (validation scenario D), ran there; v1.13.x itself is not lab-validated.
- Bootstrap and control-plane providers are not fixed. Beskar7 serves bootstrap data byte-verbatim and needs Kairos cloud-config, so stock kubeadm does not work with Beskar7 images; the lab uses the k0s and Kairos (CAPK) providers. `KubeadmControlPlane` views appear only when that kind is served.

## Kubernetes management cluster

| Item | Version |
|---|---|
| Gateway client libraries | `k8s.io/client-go`, `k8s.io/apimachinery` v0.35.x |
| Beskar7 v0.16.0 client libraries | k8s.io v0.35.x |
| Lab management cluster | k0s v1.34.3 |
| Supported range | Kubernetes versions supported by Cluster API v1.13.x for management clusters. Versions other than the lab version are untested. |

The gateway uses API discovery and the served OpenAPI schema, not compiled-in types, for Beskar7 and Cluster API kinds.

## Forge build and runtime

| Item | Version | Notes |
|---|---|---|
| Go | 1.27.5 (module toolchain) | Gateway, static binary, `CGO_ENABLED=0` |
| Node | 24 LTS, 24.15 or later | Frontend build only; nothing runs on Node in production |
| Angular | 22.3 | Supported until 2028-06. TypeScript 6.0 |
| Gateway image | `gcr.io/distroless/static-debian12:nonroot`, pinned by digest | User 65532, read-only root file system |
| Frontend image | `nginxinc/nginx-unprivileged` 1.31 Alpine slim, pinned by digest, Alpine updates applied at build | User 101 |
| Helm | 3.17 (tested) | Chart `charts/forge`, one gateway replica; the chart requires Kubernetes 1.29 or later (`kubeVersion`) |
| Connect API | `forge.v1alpha1` | Alpha. No wire-breaking change within the version, checked with `buf breaking`; the rules are in [ADR-0022](adr/0022-versioning.md) |

The gateway binary and the frontend bundle build reproducibly ([release readiness](release-readiness.md#reproducible-build)).

## Browsers

Latest stable Chromium (Chrome, Edge), Firefox and WebKit (Safari). Older versions and other engines are untested.

## Inspector contract (affects displayed data)

- Beskar7 v0.17 implements inspector contract v5.2. It works with older inspectors, but the first boot that Beskar7 starts, PCI devices and install disks given as a `/dev/disk` link need inspector v0.9.0. Beskar7 v0.16 implements contract v5. Machines with the `Kairos` image layout, the default, work with any v4.x inspector; the `Generic` layout needs inspector v0.8.0 (contract v5) or later, and an inspection before a claim needs contract v4.5 or later. Beskar7 v0.15 implements contract v4.6. Forge's lab provisioning ran with `beskar7-inspector` v0.6.0 and v0.9.0; v0.7.0 has not been tried with Forge.
- Every report field is optional. Forge shows empty values as "not reported", never as zero.
- `contractVersion`, `systemUUID`, `bootMACAddress` and `targetDisk` are recorded in `status.inspectionReport` from v0.15.0, when the inspector reports them. On v0.14.0 and older they are absent.
- Not reported by the inspector or Redfish: RAID controllers, NIC and BMC firmware, TPM, sensors, power supplies, per-disk SMART. Forge does not display these.
- PCI devices, GPUs and other accelerators among them, are in the report from Beskar7 v0.17 with inspector v0.9.0 (the list needs contract v5.1 or later), by their IDs and class, without names. The Hardware tab says when a report has none, and why.
- The report exists only after a claim, or from v0.16 after an inspection before one, and is dropped when a cleaning wipe starts. A host with no report is normal, not an error.
- `status.addresses` of hosts and machines is empty from Beskar7 v0.17, which no longer reads it from the BMC. Before, it came from Redfish EthernetInterfaces and was often empty or a placeholder. Forge shows addresses only when there are some.

## Degradation when kinds are not served

- `SystemService.GetCapabilities` checks each kind through API discovery. A kind the management cluster does not serve is reported with state `UNAVAILABLE` and the reason "the management cluster does not serve <Kind.group>". The navigation leaves out the pages of host pools, Beskar7 machines, machine templates and clusters when their kind is not served, and pages that show pools say why they are missing. A page reached directly, and the lists on other pages, show the gateway's answer, "the management cluster does not serve <Kind.group>", as an error. Forge never simulates a kind.
- Capabilities Beskar7 does not provide at all (`console.serial`, `console.graphical`, `beskar7.power`, `beskar7.secure-erase`) are always reported unavailable with the reason. `beskar7.reinspect` (v0.16) and `beskar7.inspection-policy` (v0.17) follow the version in the Beskar7 manager's image tag, and are unknown when the tag names no release, when an older manager serves only callbacks, or when the Deployments cannot be read.
- Fields absent from the served schema of an older Beskar7 are not rendered in forms. Unknown fields in live objects are preserved on update (diff-based JSON Patch).
- Feature-gated behaviour that cannot be detected through discovery (for example `PhysicalHostPool` served while `--enable-host-pools` is off, or `--cleaning-image-url` unset) is surfaced through the conditions Beskar7 sets (`PoolNotAvailable`, `CleaningNotConfigured`).
