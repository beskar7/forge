# Installing Forge

Forge runs in the management cluster next to Beskar7 and Cluster API.
Install it after Beskar7: the chart grants the gateway read access to the
Beskar7 controller Deployments in `gateway.beskar7Namespace` (default
`capb7-system`), and the install fails if that namespace does not exist. It
needs an OIDC provider (or local accounts, for installs without one), TLS at
the ingress, and RoleBindings for the people who use it. The [settings
reference](settings.md) lists every chart value and gateway flag.

## 1. Get Forge

Each release (`vX.Y.Z`, or `vX.Y.Z-rc.N` for a release candidate) publishes:

| What | Where |
| --- | --- |
| Images (linux/amd64) | `ghcr.io/beskar7/forge-gateway:<version>`, `ghcr.io/beskar7/forge-frontend:<version>` |
| Helm chart | `oci://ghcr.io/beskar7/charts/forge`, and `forge-<version>.tgz` on the [release page](https://github.com/beskar7/forge/releases) |
| Plain manifests | `forge-<version>.yaml` on the release page; [`deploy/base/forge.yaml`](../../deploy/base/forge.yaml) at the tag |
| Kustomize base | [`deploy/base`](../../deploy/base) at the tag, with an [example overlay](../../deploy/overlays/example) |
| Bundle without internet access | `forge-airgap-<version>.tar.gz` on the release page |

The examples below use `0.2.0`. The chart's images default to its
`appVersion` in `ghcr.io/beskar7`; set `global.imageRegistry` for a mirror.
Both images run as non-root with read-only root filesystems and pass the
`restricted` Pod Security Standard. Prefer pinning by digest
(`gateway.image.digest`, `frontend.image.digest`).

If the packages on GHCR are not public, pulling them needs credentials:
`docker login ghcr.io` and `helm registry login ghcr.io` with a token that may
read packages, and a pull Secret in Forge's namespace named in
`global.imagePullSecrets`.

Every image, the chart and the release files carry a build provenance
attestation from the release workflow. Check it before installing, for both
images and the chart, or for the files you use:

```bash
from=(--repo beskar7/forge --signer-workflow beskar7/forge/.github/workflows/release.yml
      --source-ref refs/tags/v0.2.0)
gh attestation verify oci://ghcr.io/beskar7/forge-gateway:0.2.0 "${from[@]}"
gh attestation verify oci://ghcr.io/beskar7/forge-frontend:0.2.0 "${from[@]}"
gh attestation verify oci://ghcr.io/beskar7/charts/forge:0.2.0 "${from[@]}"
gh attestation verify forge-airgap-0.2.0.tar.gz "${from[@]}"
```

With `--repo` alone the check would accept anything that any workflow of the
repository attested, at any version. The command prints the digest it checked:
pin that one, since a tag can be moved later.

This guide installs with Helm, which checks the values and refuses unsafe
ones. The other ways install the same objects:

- **Plain manifests.** `forge-<version>.yaml` is the chart rendered with the
  placeholder values in [`deploy/values.yaml`](../../deploy/values.yaml), in
  namespace `forge`, with the RBAC profiles but no bindings. Replace the
  placeholders (host, issuer, client ID, and the TLS and client Secret names),
  then create the namespace `forge`, the Secrets of steps 2 and 3, and run
  `kubectl apply -f`. For a public client using PKCE only, delete the
  `FORGE_OIDC_CLIENT_SECRET` entry. For other namespaces or settings, use the
  chart, or render it with `helm template`.
- **Kustomize.** Copy the [example overlay](../../deploy/overlays/example),
  point its resource at a release, e.g.
  `https://github.com/beskar7/forge//deploy/base?ref=v0.2.0`, set the
  host, identity provider and registry, and run `kubectl apply -k`. Do not set
  `namespace:` in the overlay: it would also move the Roles that must stay in
  the Beskar7 namespace.

To build the images yourself instead, check out the tag, build them with the
version the chart expects, and push them to your registry:

```bash
git checkout v0.2.0
docker build -t registry.example.com/beskar7/forge-gateway:0.2.0 \
  --build-arg VERSION=0.2.0 --build-arg COMMIT="$(git rev-parse --short HEAD)" gateway
docker build -t registry.example.com/beskar7/forge-frontend:0.2.0 frontend
docker push registry.example.com/beskar7/forge-gateway:0.2.0
docker push registry.example.com/beskar7/forge-frontend:0.2.0
```

### Without internet access

Forge needs nothing from the internet once it runs: two images, the chart or
the manifests, and an API server, plus an identity provider or [local
accounts](#without-an-identity-provider-local-accounts). The bundle
`forge-airgap-<version>.tar.gz` on the release page holds the images (as
`docker save` archives), the chart package, the plain manifests, the
kustomize layout, a README and `SHA256SUMS`. Check its attestation as above
where you download it; that needs a connection. `SHA256SUMS` is part of the
bundle and only finds files damaged on the way. Then take the bundle across
and push the images to the registry there:

```bash
tar -xzf forge-airgap-0.2.0.tar.gz && cd forge-airgap-0.2.0
sha256sum -c SHA256SUMS
docker load -i images/forge-gateway-0.2.0.tar
docker load -i images/forge-frontend-0.2.0.tar
docker tag ghcr.io/beskar7/forge-gateway:0.2.0 registry.example.com/beskar7/forge-gateway:0.2.0
docker tag ghcr.io/beskar7/forge-frontend:0.2.0 registry.example.com/beskar7/forge-frontend:0.2.0
docker push registry.example.com/beskar7/forge-gateway:0.2.0
docker push registry.example.com/beskar7/forge-frontend:0.2.0
```

Each push prints a digest; put it into `gateway.image.digest` and
`frontend.image.digest`, or `digest:` in a kustomize `images` entry. Then set
`global.imageRegistry: registry.example.com/beskar7` and install
`chart/forge-0.2.0.tgz` in place of the chart reference below, or use the
manifests or the kustomize layout from the bundle with your registry. A
registry that wants credentials needs a pull Secret in Forge's namespace,
named in `global.imagePullSecrets`.

## 2. Register the OIDC client

Create a client in your IdP:

- Redirect URI: `https://<forge-host>/auth/callback`
- Grant: authorization code with PKCE (S256)
- Scopes: `openid profile email offline_access`, plus a `groups` claim in the
  ID token. The IdP must allow `offline_access` for the client and its users
  (in Keycloak, the realm's default roles); otherwise sign-in fails at the
  code exchange. To run without it, set `gateway.oidc.scopes` to
  `openid,profile,email` if your IdP still issues refresh tokens.
- Users need a verified email address: Forge refuses unverified ones.
- Confidential or public. For a confidential client, store the secret:

```bash
kubectl -n forge create secret generic forge-oidc --from-literal=client-secret='<secret>'
```

If the IdP's certificate is issued by a private CA, put the CA certificate
in a ConfigMap and reference it; it is trusted for IdP requests only:

```bash
kubectl -n forge create configmap forge-oidc-ca --from-file=ca.crt=corp-ca.pem
```

```yaml
gateway:
  oidc:
    caBundle:
      configMap: forge-oidc-ca
      key: ca.crt
```

To revoke a user, disable them at the IdP. Signing them out there is not
enough: with `offline_access`, an offline refresh token can survive the
sign-out. Forge checks with the IdP when it refreshes, which happens on the
first request after the access token nears expiry. The session therefore
ends with the first request after one access token lifetime. An open live
view (watch) keeps streaming until it reconnects, which happens every 5 to
10 minutes. A session without user input ends after `sessions.idleTimeout`,
also while a tab with live views stays open.

## 3. Install the chart

```yaml
# values.yaml
publicUrl: https://forge.example.com
gateway:
  oidc:
    issuerUrl: https://idp.example.com/realms/platform
    clientId: forge
    clientSecret:
      existingSecret: forge-oidc
ingress:
  enabled: true
  className: nginx
  annotations:
    # Watch streams stay open up to an hour; the default 60 s would make
    # live views reconnect every minute.
    nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "3600"
  tls:
    secretName: forge-tls
```

Browsers must reach the ingress over HTTP/2, which most ingress controllers
offer by default with TLS. Every visible page holds three to five watch
streams, and over HTTP/1.1 a browser opens at most six connections to a host:
with two windows side by side, requests wait for a stream to end and pages
stay empty or stale. Tabs out of sight release their streams after 30 seconds.

Redirect HTTP to HTTPS at the ingress and send `Strict-Transport-Security`
there. Forge sees only the ingress's plain HTTP requests and does neither.
ingress-nginx does both by default for a host with TLS; check with
`curl -sI http://<forge-host>` and `curl -sI https://<forge-host>`.

With another ingress controller or load balancer, raise its idle and read
timeouts for the console host the same way.

```bash
helm install forge oci://ghcr.io/beskar7/charts/forge --version 0.2.0 \
  -n forge --create-namespace -f values.yaml
```

The chart refuses to render without `publicUrl` (https only), the issuer and
the client ID, and refuses an Ingress without TLS. The gateway refuses to
start if the issuer cannot be discovered.

### Without an identity provider: local accounts

Air-gapped and disconnected sites without an OIDC provider can use Forge's
own accounts instead (ADR-0011). Prefer OIDC where you have it: local
accounts have no multi-factor authentication, and password quality and
rotation are up to you.

Create a password hash for each person with the gateway image. Use only
hashes it makes: other Argon2id parameters are accepted, but then response
timing can reveal that the account exists. It reads the
password without echo (twice) in a terminal, or one line from stdin, and
requires at least 12 characters:

```bash
docker run --rm -it ghcr.io/beskar7/forge-gateway:<version> hash-password
```

Write the account file and store it in a Secret in Forge's namespace:

```yaml
# accounts.yaml
accounts:
  - username: lena
    passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$..."
    groups: [platform-viewers]
    displayName: Lena Example
    email: lena@example.com
  - username: oscar
    passwordHash: "$argon2id$v=19$m=65536,t=3,p=1$..."
    groups: [platform-operators]
```

```bash
kubectl -n forge create secret generic forge-local-accounts --from-file=accounts.yaml
```

Then set, instead of `gateway.oidc.issuerUrl` and `clientId`:

```yaml
gateway:
  auth:
    mode: local
  localAccounts:
    existingSecret: forge-local-accounts
```

- Usernames and groups use lower-case letters, digits and `.`, `_`, `@`, `-`
  (up to 64 characters). They get the same prefixes as OIDC identities, so
  `lena` in group `platform-viewers` is `forge:lena` in group
  `forge:platform-viewers`. `gateway.oidc.allowedGroups` also applies.
- To change accounts, use the Users page (below), where changes apply at once,
  or update the Secret. The kubelet delivers the change to
  the pod after its sync delay (typically one to two minutes; 87 seconds in
  the end-to-end test) and the gateway reads it within 10 seconds, with no
  restart. To end someone's access at once, also restart the gateway, which
  signs everyone out. Removing an account, setting `disabled: true`, changing its
  groups or changing its password ends that person's sessions, including open
  live views.
- A malformed file at startup stops the gateway. A malformed update is
  rejected and logged, and the previous accounts stay in force.
- After 5 failed sign-ins within 15 minutes, a username is locked for 15
  minutes, and each client address is limited to 20 attempts a minute. The
  address comes from `X-Forwarded-For`, which your ingress should set; without
  an ingress, all clients may share the frontend's address and its limit. The lockout is kept in gateway memory and resets when the gateway
  restarts. Sign-in failures and lockouts are logged with the username and
  client address, never the password.
- Sign-out ends the Forge session only; there is no identity provider to
  sign out of.
- Holders of the `accounts` profile can also add, change and remove accounts
  on the Users page ([Managing users in the console](#managing-users-in-the-console)).
  It writes this Secret: if a GitOps tool owns the Secret, it undoes those
  changes, so manage accounts in one place only.

## 4. Grant access

Forge acts as the signed-in user. Identities reach Kubernetes with the
configured prefixes (default `forge:`), so a user in IdP group
`platform-viewers` is group `forge:platform-viewers`.

The chart can create example ClusterRoles and bind them:

```yaml
rbacProfiles:
  create: true
  bindings:
    viewer: [platform-viewers]
    operator: [platform-operators]
    configuration: [platform-operators]
    components: [platform-operators]
    metrics: [platform-operators]
```

`viewer` reads the Beskar7 and Cluster API inventory and events. `operator`
also edits machines, machine templates, clusters, MachineDeployments and
MachineHealthChecks. Neither grants PhysicalHost or pool writes: those choose
BMC endpoints and boot images and belong in a role you define deliberately.
Neither grants Secrets; Forge never reads them.

`configuration` opens the Configuration page: a Role in
`gateway.beskar7Namespace` that lists Deployments. Holders can read the
Deployments there in full with kubectl, including credentials in the manager's
`--bmc-proxy` argument, which Forge itself does not show. Grant it accordingly.

`components` opens the Components tab of the Diagnostics page: a ClusterRole
that lists Deployments and Pods, bound only in `gateway.beskar7Namespace` and
`gateway.componentNamespaces`. The same caution applies. The namespaces must
exist when you install the chart with this binding: set the list to the Cluster
API providers you run.

`logs` opens the log of the controllers from the Components tab. It is not in
the example, and nothing is created for it until you name a group:

```yaml
rbacProfiles:
  bindings:
    logs: [platform-operators]
```

Give it to operators of the management cluster only, not to tenants. The logs
name hosts, machines and addresses of all namespaces. Forge removes the forms
of secrets it knows from them, but a log can hold others: when a BMC answers
with an error, Beskar7 logs its whole answer. With kubectl a holder can read
the log of every Pod in `gateway.beskar7Namespace` and
`gateway.componentNamespaces`, as it was written, so keep namespaces with other
workloads, such as `kube-system`, out of that list. The namespaces must exist.
The Users page shows this profile but does not grant it. People who may read
these logs in Kubernetes already, such as cluster administrators, can use the
page without it. Each opened log leaves an [audit record](#audit-records).

`metrics` opens the Metrics tab of the Diagnostics page: a ClusterRole with get
on the URL `/metrics`. Kubernetes cannot limit it to Beskar7: holders can also
read the metrics of the API server and of other components that ask Kubernetes
who may read them.

`provisioner` is for guided provisioning. Bound here it applies in every
namespace; prefer granting it per namespace on the Users page. It leaves out one
right that the flow needs, because it grants nothing on Secrets:
`create` and `delete` on `secrets`. Add it with a Role and RoleBinding of your
own in each namespace where hosts are provisioned. Holders can then delete any
Secret there ([authorization](../architecture/authorization.md)).

### Managing users in the console

The Users page (Administration in the navigation, ADR-0024) shows who has
which profile and, in local mode, the accounts. It acts as the signed-in user,
like the rest of Forge: the gateway gains no rights from it. It needs
`rbacProfiles.create: true`, and appears only to holders of these profiles:

```yaml
rbacProfiles:
  create: true
  bindings:
    access: [forge-admins]
    accounts: [forge-admins]   # local mode only
```

- `access` lists the bindings of Forge's profiles and grants and revokes
  them, for users or groups (names without the prefix; the gateway adds it).
  viewer, operator and provisioner can be granted in one namespace or in all;
  configuration and components are bound in their fixed namespaces. Kubernetes
  allows a holder to bind only Forge's profile roles, `access` itself
  included, but not only where the page binds them: with kubectl a holder can
  bind `components` cluster-wide. A holder can also read and delete any
  binding in the cluster, cluster-admin ones included. Treat `access` as a
  cluster administrator's profile.
- Grants made on the page are labelled `forge.beskar7.io/grant` and only those
  can be revoked there. Bindings from `rbacProfiles.bindings` are shown as
  managed by Helm: change them with a Helm upgrade. A Helm upgrade does not
  touch grants made on the page, and `helm uninstall` leaves them behind
  (`kubectl delete clusterrolebindings,rolebindings -A -l forge.beskar7.io/grant`).
- `accounts` (local mode) reads and replaces the account file in
  `gateway.localAccounts.existingSecret`. Holders can read every password hash
  and put any account in any group, so it is as strong as the strongest group
  in use. The page refuses to delete or disable the signed-in account, and
  refuses a change if the file changed since it was loaded, or if the
  signed-in account itself was changed in the Secret. Changes apply at once and
  end the sessions they concern. Should the gateway restart in the one to two
  minutes before the kubelet has delivered the Secret, the previous accounts
  apply until then. If you put the Secret back to exactly its previous content
  with kubectl or GitOps right after a change on the page, that takes up to
  three minutes; restart the gateway to end access at once. After removing an
  administrator, also check the Access tab for grants they made.
- In local mode, holders of `access` can grant themselves `accounts`. Either
  profile is therefore worth the strongest group bound to local accounts.
- Deleting an account does not revoke what was granted to its name; a later
  account of that name would have it. Revoke it on the Access tab.
- Both are audited like other changes; passwords never appear in records.

## Metrics (optional)

Forge shows Beskar7's metrics from a Prometheus server that already collects
them. It neither installs Prometheus nor sets up collection: the Beskar7
documentation describes the Service, ServiceMonitor and role that needs.

```yaml
gateway:
  prometheus:
    url: http://prometheus-operated.monitoring.svc:9090
    # Only if this server collects several clusters:
    selector: cluster="prod"
networkPolicy:
  extraGatewayEgress:
    - to:
        - namespaceSelector:
            matchLabels: {kubernetes.io/metadata.name: monitoring}
      ports:
        - {port: 9090, protocol: TCP}
```

For a server that wants a bearer token, name a Secret in
`gateway.prometheus.token`; this needs an https URL. `gateway.prometheus.caBundle`
adds a private CA. The scrape configuration must keep the usual `job` and
`instance` labels, and only one job may collect the manager: a second one
doubles the numbers.

## Registering hosts from the console

Registration creates a BMC credentials Secret and a PhysicalHost as the
signed-in user (ADR-0012). The example RBAC profiles grant neither, because
both choose where Beskar7 sends credentials and what it boots. Grant them
deliberately, per host namespace:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: forge-host-registrar
  namespace: hosts
rules:
  - apiGroups: [infrastructure.cluster.x-k8s.io]
    resources: [physicalhosts]
    verbs: [create]
  # Create (and later rotate) BMC credential Secrets. No get or list:
  # Forge never reads Secrets.
  - apiGroups: [""]
    resources: [secrets]
    verbs: [create, patch]
```

Without the Secret rights, the form can still register a host against a
Secret created with kubectl. Forge labels the Secrets it creates
`forge.beskar7.io/credentials=bmc`; only those can be rotated through Forge.

## Operating hosts from the console

The host page can delete a host, inspect a free one (Beskar7 v0.16, ADR-0025),
have it inspected automatically (v0.17), retry or skip its cleaning, and pause
it (ADR-0019). These need `get`, `patch` and `delete` on `physicalhosts` in the
host namespace. `patch` also allows changing the BMC address and the boot
image, so give it only to people who administer the hardware. Force release on
the machine page needs `get` and `patch` on `beskar7machines`, which the
operator profile includes.

## Operating clusters from the console

The cluster page can scale machine deployments and pause the cluster, and the
machine page can delete the Cluster API Machine (ADR-0020). These need `get`
and `patch` on `machinedeployments` and `clusters`, and `get` and `delete` on
`machines`. The operator profile includes them.

## Audit records

The gateway writes one JSON line to standard output for every change it was
asked for, whether it succeeded or not, for every controller log that was
opened or refused, and for sessions and refused sign-ins (ADR-0021, ADR-0027). Its ordinary log goes to standard error. To read the records:

```sh
kubectl -n <namespace> logs --tail=-1 -l app.kubernetes.io/component=gateway | grep '"audit":true'
```

| Field | Meaning |
|---|---|
| `user`, `subject` | Kubernetes user name, and the identity provider's subject. A refused local sign-in has the name that was typed, without the prefix |
| `session` | Joins the records of one session |
| `request` | Joins the records of one request; the audit ID in the API server's log |
| `action` | Such as `update`, `delete`, `delete-claimed-host`, `force-release-host`, `get-controller-log`, `session-start`, `session-end`, `sign-in` |
| `outcome` | `success`, `refused` (by Forge, nothing was sent), `failed` (refused by the API server, or a dry run that did not succeed), `unknown` (may have taken effect) |
| `detail` | The reason, or the fields an update changed, never their values |
| `client` | `X-Forwarded-For` of a sign-in or session, then `|` and the address the gateway saw (the frontend proxy). A client can put any addresses at the start of the chain; only the entries your own proxies appended at its end can be trusted. With the chart behind one ingress that appends to the header, the last entry is the ingress (added by the frontend proxy) and the one before it is the client as the ingress saw it |

The node keeps only the newest part of a container's output and deletes it with
the Pod, and `kubectl logs` shows only the current file. Ship the records to a
store that the cluster's users cannot write to, and keep them as long as your
rules require. Anybody who can reach the sign-in page can cause records, so
limit the rate of requests to `/auth/` at your ingress.

For evidence that does not depend on Forge, turn on auditing in the API
server. Its events name the gateway's service account as `user` and the person
as `impersonatedUser`. These rules keep the changes made through Forge without
their contents, and leave out the console's permission checks:

```yaml
apiVersion: audit.k8s.io/v1
kind: Policy
omitStages: [RequestReceived]
rules:
  - level: None
    users: ["system:serviceaccount:<namespace>:<service account>"]
    resources: [{group: authorization.k8s.io}]
  - level: Metadata
    users: ["system:serviceaccount:<namespace>:<service account>"]
    verbs: [create, update, patch, delete]
```

Put them before broader rules: the first match decides.

## What the gateway itself may do

- Impersonate users and groups (cluster-wide; Kubernetes cannot restrict
  impersonation by name prefix, so the gateway requires both prefixes,
  refuses to start without them, and rejects `system:` identities).
- List Deployments in the Beskar7 namespace. Every signed-in user is shown
  the controller's version, whether it is available and whether host pools
  are on, even without rights in that namespace.
- Discovery and OpenAPI reads, which every authenticated identity has.

It has no other rights. Keep its namespace free of other workloads.

## Network policy

Enabled by default: the frontend accepts port 8080 and talks only to the
gateway and DNS; the gateway accepts only the frontend and talks to ports 443
and 6443 and DNS. Restrict the frontend's sources with
`networkPolicy.ingressFrom`.

- To narrow the gateway's egress, list the API server endpoint addresses
  (`kubectl get endpoints kubernetes`) and your IdP's addresses in
  `networkPolicy.gatewayEgressCIDRs`. Policies are evaluated after Service
  translation, so the `kubernetes` Service ClusterIP does not work there.
- An IdP on another port (for example an in-cluster Keycloak) needs an entry
  in `networkPolicy.extraGatewayEgress`; otherwise the gateway cannot
  discover it and refuses to start.
- On Cilium, `ipBlock` rules do not match a host-network API server. Set
  `networkPolicy.enabled=false` and supply your own policies, using a
  CiliumNetworkPolicy with `toEntities: [kube-apiserver]` for the gateway.

## Sessions and replicas

Sessions live in gateway memory, so the chart runs exactly one gateway
replica and refuses more: requests reach the gateway through the frontend
pods and a ClusterIP Service, where ingress affinity cannot pin a user to a
gateway pod. A gateway restart signs everyone out. The frontend scales
freely.

During an upgrade the old gateway keeps serving for
`gateway.shutdownDelaySeconds` (default 5) after it is told to stop, so
proxies stop routing to it first; requests in that window are answered by
the old version. It then allows open requests 5 seconds, ends watch
streams (the console reconnects to the new pod) and exits within 15
seconds. `gateway.terminationGracePeriodSeconds` (default 30) must exceed
the delay plus 15; the chart refuses values that do not. Frontend pods
wait 5 seconds before nginx stops, for the same reason.

## Upgrading

Push the images of the new version. Put their digests or tags into your values
file: the chart uses what `gateway.image` and `frontend.image` say, so a digest
left from before keeps the old version running although the upgrade succeeds.
Then upgrade with that file:

```bash
helm upgrade forge oci://ghcr.io/beskar7/charts/forge --version <new version> \
  -n forge -f values.yaml --wait
```

- Everyone is signed out, because sessions live in the gateway. Pages keep
  loading, and live views reconnect after signing in again.
- For a second or two both versions answer. A page opened just then can stay
  empty until it is loaded again.
- A tab that was open before loads the page again when it needs a file that
  the new version no longer has. Text that was typed but not saved is lost
  then.
- Without the values file, use `--reset-then-reuse-values` (Helm 3.14 or
  later), and `--set` for the new digests or tags. `--reuse-values` also keeps
  the old chart's defaults, such as a memory limit that is too small for the
  new gateway.
- The chart installs no CustomResourceDefinitions and Forge keeps no data of
  its own in the cluster, so there is no data to migrate in either direction.

If the new pods do not start, the old ones keep serving and
`helm upgrade --wait` reports a failure after its timeout.

## Rolling back

```bash
helm history forge -n forge
helm rollback forge <revision> -n forge --wait
```

This also signs everyone out, and returns to the old chart's way of replacing
pods: with a chart that replaces the frontend one Pod at a time, pages can
stay empty for some ten seconds. Pick the newest revision that the history
calls `deployed` or `superseded`: without one, Helm returns to the revision
before, which may be another failed upgrade. The images of that version must
still be in your registry.

## Uninstalling

Grants made on the Users page are not part of the release: remove them with
`kubectl delete clusterrolebindings,rolebindings -A -l forge.beskar7.io/grant`.

```bash
helm uninstall forge -n forge --wait
```

This removes everything the chart created, including the ClusterRoles and their
bindings. Secrets and ConfigMaps you created for Forge stay, and so do hosts,
machines, clusters and the credentials Secrets made through the console.
