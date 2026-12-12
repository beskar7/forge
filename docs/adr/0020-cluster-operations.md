# ADR-0020: Cluster operations

Status: accepted (2026-12-12)

## Context

Operators scale machine deployments, remove single machines and pause clusters. On bare metal each of these reaches servers: a new machine overwrites the disks of the host it claims, and a removed one powers its server off. Cluster API's behaviour, checked in its source (v1.13) and in Beskar7 v0.15.1:

- Scaling down lets Cluster API pick the machines. It drains each node, without a time limit unless one is set.
- Deleting a Machine that a MachineSet owns gives a replacement on an available host, not one machine less. The replacement comes once the old Machine is gone, so after its host was released.
- Deleting a control plane machine by hand can cost etcd its majority. KubeadmControlPlane checks for that and holds the deletion; other providers may not.
- `Cluster.spec.paused` stops Cluster API and Beskar7 for the whole cluster. The annotation `cluster.x-k8s.io/paused` on a Cluster pauses only the Cluster object. Neither pauses the PhysicalHosts, and neither stops a server that is already being inspected or installed: the inspector on it goes on, Beskar7 still serves it the bootstrap data, and it can write the disk.
- Beskar7 releases a host even when its BMC does not answer, so its server may still be running.
- A count set by a cluster topology or the cluster autoscaler is set again by them.

## Decision

- **Scaling** changes `spec.replicas` and nothing else, as an ordinary update. The form reads the deployment when it opens and pins the change to that version. It says how many machines appear or go, and asks for the deployment's name only to scale down. It is offered for deployments that use a Beskar7 template, and not where a topology sets the count.
- **Deleting a Machine** is allowed in the gateway, pinned to uid and resourceVersion. The gateway refuses it for a machine that a control plane object owns; there is no override. Creating and editing Machines stay outside the generic service. The console says whether a replacement follows, and asks for the name.
- **Pausing** sets `spec.paused`. Resuming clears that and the annotation, and warns that waiting deletions and installations start, and that clusterctl may be the one who paused the cluster.
- **Rights.** Everything runs as the signed-in user. The chart's operator profile gets `delete` on machines. It could already delete clusters and machine deployments, so this is no wider.

## Consequences

- The control plane refusal covers deleting the Machine. The same right on Beskar7Machines still allows deleting the one behind it, through the API or kubectl; the console does not offer that.
- Scaling a control plane is not offered.
- Which machine goes when scaling down cannot be chosen in Forge.
- A paused cluster that is being deleted must be resumed with kubectl.
