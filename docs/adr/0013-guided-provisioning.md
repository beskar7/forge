# 0013: Guided provisioning of a single Kairos k3s node

- Status: Accepted
- Date: 2026-12-11

## Context

Provisioning a node with Beskar7 takes six objects that refer to each other by name: the bootstrap Secret, a Beskar7Cluster, a Cluster, a Beskar7Machine, a Machine, and a PhysicalHost to claim. Beskar7's `examples/kairos-k3s-node.yaml` is the end-to-end proven set for one node. Two of those objects are ones Forge's generic resource service does not write:
- A CAPI Machine is read-only there, because CAPI owns it under a MachineDeployment or control plane.
- A Secret is refused outright (ADR-0004).

The bootstrap Secret's value is a Kairos `#cloud-config` that Beskar7 hands to the host byte for byte. A free-form editor in the browser would let any text through, including a password.

The example also hard-codes one host's name in the cloud-config, as the kubelet provider ID. CAPI binds the Machine to the Node by that ID. If the machine claims a different host than the one named there, the Machine never reaches Running, and the node cannot be fixed in place.

## Decision

A separate `ProvisioningService.ProvisionNode` builds the example's objects on the gateway from structured, validated fields.

- **Fixed objects, structured input.** The request carries names, the node IP, image URLs, the digest or digest URL, an optional disk and hardware minimums, the Kubernetes version, SSH public keys, the pod and service CIDRs, and whether the image sets the provider ID itself. The gateway builds the objects; the browser never sends an object.
  - The generic resource service keeps Machines read-only and Secrets refused.
- **Cloud-config rendered by the gateway.** It contains the hostname, a `kairos` user with SSH keys and no password, and the k3s arguments `--tls-san` and `--node-ip`.
  - It also sets the kubelet provider ID `b7://<namespace>/<host>`, unless the image runs Beskar7's provider-id stage. The example says never to set both.
  - It is encoded as YAML from data, not templated, and SSH keys are parsed as single-line `authorized_keys` entries without options, so no input can add keys to the document.
  - Image URLs may not carry credentials, because Beskar7 puts them on the host's kernel command line and in status.
- **The host is pinned.** The user picks an Available, unclaimed PhysicalHost. Forge labels it `forge.beskar7.io/provision-target=<machine>`, and the Beskar7Machine's `hostSelector` matches that label. So the machine can claim only that host, and the provider ID in the cloud-config is the one Beskar7 stamps.
  - The label patch tests the host's `resourceVersion` from the checks, so a host that changed in between is refused.
  - A host already pinned, or a machine name already pinned elsewhere, is refused.
- **Order keeps every intermediate state inert:**
  1. Pin the host.
  2. Create the Beskar7Cluster.
  3. Create the Cluster.
  4. Create the Beskar7Machine, which waits for its owner Machine.
  5. Create the Machine.
  6. Create the bootstrap Secret. It is owned by the Machine, so it is deleted with it. Until it exists, Beskar7 waits on `BootstrapDataReady`.
- **Dry run first, then undo on failure.** Every request first runs all six writes as a server-side dry run, and stops at the first failure. A real run starts only if every dry run passes. If a real write still fails, the steps already done are undone newest first:
  - created objects are deleted, pinned to their UID;
  - the label is removed after a JSON Patch test of its value.
  - The undo runs even if the browser disconnects. Each step's outcome (done, failed, undone, undo failed) is returned and audited.
- **As the user.** Every read and write is impersonated. The chart's optional `provisioner` ClusterRole holds exactly these permissions:
  - get, list and patch on PhysicalHosts;
  - get, list, create and delete on Beskar7Clusters, Beskar7Machines, Clusters and Machines;
  - create and delete on Secrets.

  It is meant for a RoleBinding per namespace.

## Consequences

- An operator can provision a node from the console without writing YAML. The flow matches upstream's proven example and nothing else.
  - MachineDeployments, control planes and ClusterClass topologies are out of scope.
  - A custom cloud-config is not supported.
- The Secret holds no credential: only public keys and k3s arguments. The rendered value is returned so the user can review it before creating.
  - The API server's answer to the Secret create is decoded by the gateway and discarded.
- **Leftovers that are not undone:**
  - The pin label stays on the host after a successful run and is visible on the host page. It means nothing to Beskar7 beyond the selector match.
  - Releasing the node is the Machine's delete, through Cluster API. The Cluster and Beskar7Cluster are removed with the Cluster.
- **Undo limits:**
  - An undo that the API server refuses (RBAC changed mid-run, a finalizer) is reported, not retried.
  - Deleting a Machine with a live CAPI controller is asynchronous, so "undone" means "deletion accepted".
- The flow cannot check the image, the digest or the boot infrastructure. Those show up as Beskar7 conditions on the machine page (M5b).
