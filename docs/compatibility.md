# Compatibility

Date: 2026-12-11. Field-level detail is in [feature-coverage.md](feature-coverage.md).

## Beskar7

| Beskar7 version | Status | Notes |
|---|---|---|
| v0.14.x | Supported target | All kinds, including `PhysicalHostPool` (behind `--enable-host-pools`). Runs in the lab (v0.14.0, with `--enable-host-pools` since 2026-12-11). |
| `main` after v0.14.0 (expected v0.15) | Tracked | Analysed at `c3156a8`. Adds `PhysicalHost.spec.inspection`, `status.inspection`, the `Onboarding` state and the `HardwareInventoried` condition (API only, not acted upon), and records the v4.5 report fields. Forge displays these when present and does not offer onboarding actions. |
| v0.13.0 | Works without `PhysicalHostPool` | Ran in the lab before its upgrade to v0.14.0. The pool kind is not served, so `beskar7.hostpools` is reported unavailable and pool views are hidden. `consumerPool` and `poolRef` are absent from the schema. |
| v0.12.x and older | Untested | Missing fields (`cleaning` before v0.12.0, `networkDataSecretRef` and `matchAt` before v0.11.0) are simply absent; Forge renders from the served OpenAPI schema. No guarantees. |

Forge reads the controller image tag from the Beskar7 manager Deployment (label `control-plane=controller-manager`) in the configured namespace and reports it in `GetCapabilities`.

## API group and version

- `infrastructure.cluster.x-k8s.io/v1beta2` only. It is the single served and storage version of every Beskar7 CRD, with no conversion webhook. Older Beskar7 API versions are not supported.

## Cluster API

- Cluster API v1.13.x, contract `v1beta2` (`cluster.x-k8s.io/v1beta2`). Beskar7 v0.14.0 is built against CAPI v1.13.8.
- The lab runs Cluster API core v1.12.2 (same `v1beta2` contract). Lab validation, including guided provisioning (validation scenario D), ran there; v1.13.x itself is not lab-validated.
- Bootstrap and control-plane providers are not fixed. Beskar7 serves bootstrap data byte-verbatim and needs Kairos cloud-config, so stock kubeadm does not work with Beskar7 images; the lab uses the k0s and Kairos (CAPK) providers. `KubeadmControlPlane` views appear only when that kind is served.

## Kubernetes management cluster

| Item | Version |
|---|---|
| Gateway client libraries | `k8s.io/client-go`, `k8s.io/apimachinery` v0.35.x |
| Beskar7 v0.14.0 client libraries | k8s.io v0.35.x |
| Lab management cluster | k0s v1.34.3 |
| Supported range | Kubernetes versions supported by Cluster API v1.13.x for management clusters. Versions other than the lab version are untested. |

The gateway uses API discovery and the served OpenAPI schema, not compiled-in types, for Beskar7 and Cluster API kinds.

## Browsers

Latest stable Chromium (Chrome, Edge), Firefox and WebKit (Safari). Older versions and other engines are untested.

## Inspector contract (affects displayed data)

- Beskar7 implements inspector contract v4.5 (frozen v4.x line, additive only). Paired inspector: `beskar7-inspector` v0.6.0; v0.5.2 (contract v4.4) still works.
- Every report field is optional. Forge shows empty values as "not reported", never as zero.
- `contractVersion`, `systemUUID`, `bootMACAddress` and `targetDisk` are recorded in `status.inspectionReport` only on `main` (unreleased). On v0.14.0 and older they are absent.
- Not reported by the inspector or Redfish: accelerators and GPUs, PCI devices, RAID controllers, NIC and BMC firmware, TPM, sensors, power supplies, per-disk SMART. Forge does not display these.
- The report exists only after a claim and is dropped when a cleaning wipe starts. A host with no report is normal, not an error.
- `status.addresses` comes from Redfish EthernetInterfaces and is often empty on real BMCs and sushy-emulator.

## Degradation when kinds are not served

- `SystemService.GetCapabilities` checks each kind through API discovery. A kind the management cluster does not serve is reported with state `UNAVAILABLE` and the reason "the management cluster does not serve <Kind.group>". The frontend hides or disables the matching views and actions and shows the reason; it never simulates the kind.
- Capabilities Beskar7 does not provide at all (`console.serial`, `console.graphical`, `beskar7.power`, `beskar7.reinspect`, `beskar7.secure-erase`) are always reported unavailable with the reason.
- Fields absent from the served schema of an older Beskar7 are not rendered in forms. Unknown fields in live objects are preserved on update (diff-based JSON Patch).
- Feature-gated behaviour that cannot be detected through discovery (for example `PhysicalHostPool` served while `--enable-host-pools` is off, or `--cleaning-image-url` unset) is surfaced through the conditions Beskar7 sets (`PoolNotAvailable`, `CleaningNotConfigured`).
