# 0016: Beskar7 component configuration: read the Deployment, export Helm values

- Status: Accepted
- Date: 2026-12-12

## Context

Beskar7 is configured through flags of its manager (host pools, disk cleaning, callback URL, watched namespaces, BMC proxy). There is no configuration object. Operators set the flags through the Helm chart's values, or through a kustomize overlay on the release manifests. Forge showed only one of them (host pools) and only as a capability.

Options considered:

- **Patch the controller Deployment from Forge.** The next `helm upgrade`, `clusterctl upgrade` or GitOps sync reverts it. Several settings also need RBAC, certificate or Service changes that only the chart or the manifests make. It would give Forge users a way to change a privileged controller.
- **Run Helm in the gateway.** The gateway would need to read and write release Secrets and everything the chart contains, close to cluster-admin.
- **Read the Deployment and export values.** Forge shows what runs, checks a proposed change, and hands over a file. The tool that owns the installation applies it.

## Decision

A **Configuration** page shows the running Beskar7 manager's settings, lets the user propose changes, and exports Helm values. Forge writes nothing to the cluster.

- **Reading.** `SystemService.GetComponentConfiguration` lists the manager Deployments in the configured Beskar7 namespace **as the signed-in user**. The gateway's own right to list them (version reporting) is not used: manager arguments can hold credentials (`--bmc-proxy=http://user:password@…`), so Kubernetes RBAC decides who sees them. The chart's `rbacProfiles` include a Role for it, separate from viewer.
- **What is returned.** Parsed flags, not raw arguments. Values are returned only for flags the gateway knows. A URL's credentials, query and fragment are removed and the flag is marked redacted. A value that looks malformed, for example two arguments joined into one, is withheld whole, and a malformed flag name is never repeated: the Deployment of a manager that refuses its arguments still exists. A value that uses `$(VAR)`, or that a later `$(VAR)` argument could override, is reported as unresolved, and an unknown flag by name only. Environment variables are returned by name only.
- **Mapping** (frontend, `configuration/settings.ts`). Each setting names its flag, its chart value, the manager's default and the chart's default. It is written for Beskar7 v0.14 to v0.17, which have the same flags and the same defaults for the mapped chart values, except that v0.16 adds the onboarding timeout and v0.17 the limit on inspections at once, each shown only for a manager that has it; another version gets a warning. Flags the chart cannot set (timeouts, concurrency, log options) are shown, with a warning when they differ from what the chart would run, because a Helm install would not carry them.
- **Export.** The file holds each setting that differs from the chart's default, plus each one the user changed, even back to the default: `--reset-then-reuse-values`, which the Beskar7 chart documentation requires, otherwise keeps the old value. A setting Forge could not read exactly is left out and named in a comment. Credentials are refused as input, so they never reach the file.
- **Applying.** For a Helm release the page shows the `helm upgrade` command, unless the Deployment carries Flux or Argo CD labels: then the values belong in that tool's configuration. For an installation from manifests it says the values are for a Helm install, not to be added on top of the running one, and lists the changed manager flags for an overlay instead.

## Consequences

- A callback-only instance (`--controllers=none`) gets no settings or export: it refuses most of them, and the chart does not deploy it.
- Forge sees the Deployment, not the release's values. If someone changed the Deployment directly, the two differ, and the next upgrade brings the release's values back. The page and the file point to `helm get values`.
- The file is an overlay, not a full `values.yaml`. Replicas, image, resources, environment variables, certificates, Service exposure and network policy are not in it, and the file says so.
- Settings the Deployment does not reveal cannot be checked. The main one is the certificate's names (`callback.externalNames`, `callback.externalIPs`), which must cover a changed callback URL; the page warns about it.
- The mapping has to be reviewed for each Beskar7 release.
