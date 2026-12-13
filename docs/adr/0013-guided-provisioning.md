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
- **The host is pinned.** The user picks an Available, unclaimed PhysicalHost outside any host pool. Forge labels it `forge.beskar7.io/provision-target=<machine>-<random>`, and the Beskar7Machine's `hostSelector` matches that value. So the machine can claim only that host, and the provider ID in the cloud-config is the one Beskar7 stamps.
  - The random suffix makes the value unique to the request. Two concurrent requests for the same machine name can never pin two hosts that one selector would match.
  - The label patch tests the host's `resourceVersion` from the checks, so a host that changed in between is refused.
  - A host pinned for a Beskar7Machine that still exists, or that carries a pool membership label, is refused. A pin that no Beskar7Machine in the namespace selects (none with that `matchLabels` value, none with a `matchExpressions` entry on the label, counting machines being deleted) was left by an earlier run, and the pin step replaces it. The form offers such hosts with a note, and offers no pinned host when it cannot read the machines. A pool may lend its hosts to machines of other namespaces, which could claim the host first. (Beskar7 searches only the machine's own namespace when it has no `poolRef`, so other namespaces' plain machines cannot match.)
- **Order keeps every intermediate state inert:**
  1. Create the Beskar7Cluster.
  2. Create the Cluster.
  3. Create the Beskar7Machine, which waits for its owner Machine.
  4. Pin the host.
  5. Create the bootstrap Secret, owned by the Beskar7Machine, so it is deleted when Cluster API deletes that.
  6. Create the Machine.

  The Beskar7Machine comes before the pin. Once the host carries this request's pin, a machine selecting it already exists, so a concurrent request sees the pin as live and never mistakes it for one left by an earlier run. If two requests check the same unpinned host at once, the second pin fails its `resourceVersion` test and that run is undone. The pin still comes before the Machine, so nothing can claim the host before it is pinned.

  The Secret must exist before the Machine. Once the Machine owns the Beskar7Machine, Beskar7 claims the host and then reads the Secret. A missing Secret is a terminal `BootstrapDataUnavailable` failure, not a wait, so creating it after the Machine would race the controller.
- **Dry run first, then undo on failure.** Every request first runs all six writes as a server-side dry run, and stops at the first failure. A real run starts only if every dry run passes. If a real write still fails, the steps already done are undone newest first:
  - created objects are deleted, pinned to their UID;
  - the label is removed after a JSON Patch test of its value. A pin left by an earlier run that this request replaced is removed, not restored: no machine selects it, so the host is pinnable either way.
  - The undo runs even if the browser disconnects. A browser that goes away stops the run, and what was done is undone.
  - Every object a run creates carries the annotation `forge.beskar7.io/provision-run` with that run's pin value. When a create fails in a way that leaves open whether the object was stored (the browser went away, the connection dropped, a timeout or an internal error; not a refusal such as forbidden, invalid or already exists), the gateway reads the name back; if the object carries this run's value, it counts as created and the undo deletes it.
  - Each step's outcome (done, failed, undone, undo failed) is returned and audited.
- **As the user.** Every read and write is impersonated. The flow needs:
  - get, list and patch on PhysicalHosts;
  - get, list, create and delete on Beskar7Clusters, Beskar7Machines, Clusters and Machines;
  - create and delete on Secrets.

  The chart's optional `provisioner` ClusterRole holds all of these except the Secret verbs, and is meant for a RoleBinding per namespace. As with BMC credentials (ADR-0012), Forge's profiles never grant Secret writes: an administrator adds create and delete on Secrets with a namespaced Role, deliberately, in each provisioning namespace. Kubernetes RBAC cannot narrow these verbs to the flow's own objects, so the role is broader than the flow needs: the same user can, with kubectl, patch any field of a host in that namespace (including its claim) and delete any Cluster or Machine there; with the added Secret Role, also delete any Secret there (including BMC credentials). Bind it only to people who may do that. An admission policy can narrow it further: for example, allow host patches only on the pin label, and Secret deletes only on Secrets labelled `app.kubernetes.io/managed-by: beskar7-forge`.

## Consequences

- An operator can provision a node from the console without writing YAML. The flow matches upstream's proven example and nothing else.
  - MachineDeployments, control planes and ClusterClass topologies are out of scope.
  - A custom cloud-config is not supported.
- The Secret holds no credential: only public keys and k3s arguments. The rendered value is returned so the user can review it before creating.
  - The API server's answer to the Secret create is decoded by the gateway and discarded.
- **Leftovers that are not undone:**
  - The pin label stays on the host after a successful run and is visible on the host page. It means nothing to Beskar7 beyond the selector match. Once the cluster is deleted and no Beskar7Machine selects the label, a later run may replace it. Beskar7MachineTemplates are not checked: a template selecting a Forge pin value would be hand-written, and a machine made from it is seen as soon as it exists.
  - Releasing the node is the Machine's delete, through Cluster API. The Cluster and Beskar7Cluster are removed with the Cluster.
- **Undo limits:**
  - An undo that the API server refuses (RBAC changed mid-run, a finalizer) is reported, not retried.
  - Deleting a Machine with a live CAPI controller is asynchronous, so "undone" means "deletion accepted".
- The browser can lose the connection mid-run. It then cannot know whether the run finished, so it says so and points to the machine and host pages; only a refusal before the first write is reported as "nothing was created".
- The flow cannot check the image, the digest or the boot infrastructure. Those show up as Beskar7 conditions on the machine page (M5b).
