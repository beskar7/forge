# Beskar7 CRDs (test fixtures)

Copied unmodified from Beskar7 `config/crd/bases` at commit c3156a8 (v0.14.0),
licensed Apache-2.0. Used only to serve the Beskar7 kinds from the envtest API
server. Refresh them when Forge targets a newer Beskar7 release.

`cluster.x-k8s.io_clusters.yaml` and `cluster.x-k8s.io_machines.yaml` are the
Cluster API (v1.12.2, Apache-2.0) Cluster and Machine CRDs, exported from an
install with `kubectl get crd` and reduced to the v1beta2 version with
conversion set to `None` (envtest runs no conversion webhook). They serve the
guided provisioning tests (ADR-0013).
