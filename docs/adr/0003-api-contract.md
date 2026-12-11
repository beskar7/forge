# 0003: Connect RPC contract and generic allowlisted resource service

- Status: Accepted
- Date: 2026-12-11

## Context

The console must cover every writable field of every Beskar7 kind, preserve unknown fields, and keep working when Beskar7 adds fields. Mapping each CRD into protobuf messages would duplicate the CRD schema, lose unknown fields and need a contract change for every Beskar7 release.

## Decision

- Contract package `forge.v1alpha1`, versioned independently of Beskar7's Kubernetes API. Buf lint `STANDARD`, breaking check `FILE` against `main`.
- `ResourceService` operates on an explicit allowlist of kinds. Objects travel as the JSON the API server returned (after redaction) inside `Object.json`. Schemas come from the API server's OpenAPI v3 document (`GetSchema`), so forms follow the installed CRD version.
- `SystemService` reports gateway info, the session and capabilities. Capabilities that Beskar7 does not offer are returned as `STATE_UNAVAILABLE` with a reason.
- Watches are server-streaming RPCs. An expired resource version ends the stream with `OUT_OF_RANGE`; the client relists.
- Every request names a `ClusterRef`. One management cluster is served today; the field keeps contracts stable for later multi-cluster support. Workload clusters are Cluster API `Cluster` objects inside a management cluster and are never `ClusterRef`s.
- There is no unrestricted Kubernetes proxy.

## Consequences

- New Beskar7 fields appear in YAML and schema-derived forms without a Forge release.
- Domain logic that needs aggregation (overview capacity, topology) is added as dedicated RPCs computed with the caller's identity.
