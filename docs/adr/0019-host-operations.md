# 0019: Host operations: explain the state, block deleting a claimed host

- Status: Accepted
- Date: 2026-12-12

## Context

Beskar7 lets a few small writes have large effects. Deleting a PhysicalHost is accepted while a machine claims it: nothing powers the server off or wipes it, and a machine that did not claim through a pool goes on to claim another available host and overwrites it. The `force-release` annotation makes a release skip the power-off. Turning cleaning off while a wipe has failed hands the old disks to the next machine. None of this is visible in the YAML.

## Decision

- **A claimed host is not deleted by default.** The gateway reads the host, and `ResourceService.Delete` refuses one with a `consumerRef`. Deleting it all the same is a call of its own, `HostOperationsService.DeleteClaimedHost`. The delete carries the uid and the resourceVersion that were checked, so a claim made in between makes it fail. The console explains how to release the host first, and asks for an explicit override and the typed name.
- **Force release only on a machine that is being deleted.** Beskar7 also honours the annotation when it is set during a release. On a live machine it would stay, and silently apply to some later release. So `HostOperationsService.ForceReleaseHost` refuses a machine that is not being deleted, that Beskar7 has already released, that no Cluster API Machine owns, or that clusterctl is moving. Ordinary updates and creates may not set the annotation, also not in metadata embedded in a machine deployment or a cluster topology, because Cluster API copies that onto running machines.
- **The rest are ordinary updates.** Retry cleaning sets a new `spec.cleaning.request`, skip cleaning sets `spec.cleaning.mode: Disabled`, pause and resume set and remove `cluster.x-k8s.io/paused`. The gateway needs no special case for them.
- **Only what works now is offered.** Retry appears only for a host held after a failed wipe. A paused host offers only resume, because Beskar7 ignores it, its deletion included.
- **A confirmation is for one state.** It says what happens to this host as it is now. If the claim, the state or the cleaning settings change meanwhile, it is withdrawn. The typed name is asked where data or a running server is at stake, which includes resuming a host that Beskar7 then wipes, or boots while it may be on.
- **Rights.** Everything runs as the signed-in user. Forge adds no right of its own.
- **A service of its own (amended 2026-12-13).** The two decisions above that a generic call cannot express, deleting a claimed host and force release, are in `HostOperationsService`, not in the generic `ResourceService`. Each is a named call, so the audit stream records it as `delete-claimed-host` or `force-release-host`, and the generic service has no Beskar7 override that a client must know about. They were first `ResourceService.ForceRelease` and `DeleteRequest.allow_claimed`, which were removed before the first release ([ADR-0022](0022-versioning.md)).

## Consequences

- The block protects against mistakes made through Forge. Someone with the right to delete a PhysicalHost can still do so with kubectl, or override it.
- Deleting a host through Forge also needs the right to read it.
- Forge cannot see whether a server is really off. Where that matters, the operator must state it.
- Pausing is not maintenance: Beskar7 can still claim a paused host. Maintenance needs a change in Beskar7.
- Scaling a machine deployment, deleting a Cluster API Machine and pausing a cluster are separate work.
