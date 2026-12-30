# Settings reference

Every value of the Helm chart, and every flag and environment variable of the
gateway. The [install guide](install.md) explains how to use them. This page is
for the version it is checked out with: for an installed release, read it at
that release's tag.

A test compares this page with the chart and the gateway, so a setting that is
missing here, or has another default, fails CI.

## Chart values

Set these in your values file. `helm show values` prints the same defaults for
the chart version you use. The chart refuses values it can tell are wrong, such
as a `publicUrl` without TLS.

Always needed: `publicUrl`, and either `gateway.oidc.issuerUrl` and
`gateway.oidc.clientId`, or, with local accounts,
`gateway.localAccounts.existingSecret`.

### General

| Value | Default | Meaning |
|---|---|---|
| `publicUrl` | `""` | Required. Address of the console in the browser: `https://`, without a path. Gives the OIDC redirect URL, the allowed origin, the allowed `Host` and the Ingress host |
| `global.imageRegistry` | `ghcr.io/beskar7` | Prefix of both images. Set it to your mirror. Empty uses the repository names as they are |
| `global.imagePullSecrets` | `[]` | Pull Secrets for both Deployments, as in a Pod: `[{name: my-secret}]` |

### Sign-in

| Value | Default | Meaning |
|---|---|---|
| `gateway.auth.mode` | `oidc` | `oidc` for your identity provider, or `local` for Forge's own accounts ([ADR-0011](../adr/0011-local-accounts.md)) |
| `gateway.localAccounts.existingSecret` | `""` | Required in `local` mode. Secret with the [account file](install.md#without-an-identity-provider-local-accounts), in Forge's namespace |
| `gateway.localAccounts.key` | `accounts.yaml` | Key of the account file in that Secret |
| `gateway.oidc.issuerUrl` | `""` | Required in `oidc` mode. Issuer of your identity provider, `https://` |
| `gateway.oidc.clientId` | `""` | Required in `oidc` mode. Client registered for Forge |
| `gateway.oidc.clientSecret.existingSecret` | `""` | Secret with the client secret, in Forge's namespace. Empty for a public client, which uses PKCE only |
| `gateway.oidc.clientSecret.key` | `client-secret` | Key of the client secret in that Secret |
| `gateway.oidc.tokenAuthMethod` | `auto` | How a confidential client authenticates at the token endpoint: `auto` (from the provider's discovery document), `basic` or `post` |
| `gateway.oidc.caBundle.configMap` | `""` | ConfigMap with PEM certificates of a private CA, in Forge's namespace. Trusted for the identity provider only, besides the public CAs |
| `gateway.oidc.caBundle.key` | `ca.crt` | Key of the certificates in that ConfigMap |
| `gateway.oidc.redirectUrl` | `""` | Empty uses `<publicUrl>/auth/callback` |
| `gateway.oidc.scopes` | `""` | Comma-separated. Empty uses `openid,profile,email,offline_access` |

These also apply in `local` mode, except for the two claims:

| Value | Default | Meaning |
|---|---|---|
| `gateway.oidc.usernameClaim` | `email` | Token claim that becomes the Kubernetes user name. With `email`, Forge refuses users whose address is not verified |
| `gateway.oidc.usernamePrefix` | `"forge:"` | Put in front of every user name. Must not be empty or start with `system:`. Your role bindings must use the prefixed name |
| `gateway.oidc.groupsClaim` | `groups` | Token claim that holds the groups |
| `gateway.oidc.groupsPrefix` | `"forge:"` | Put in front of every group. Same rules as for the user name |
| `gateway.oidc.allowedGroups` | `[]` | When set, only these groups are passed to Kubernetes; names without the prefix. It does not stop people outside them from signing in |

### Sessions and limits

| Value | Default | Meaning |
|---|---|---|
| `gateway.sessions.maxLifetime` | `12h` | A session ends after this time at the latest. Whole hours or minutes: `12h`, `90m` |
| `gateway.sessions.idleTimeout` | `1h` | A session ends after this time without user input. Use at least a few minutes, because input is reported at most once a minute. `0m` turns it off |
| `gateway.sessions.maxSessions` | `10000` | Sessions kept at once, for all users. When full, new sign-ins are refused. One user can have 10; one more ends that user's oldest |
| `gateway.maxWatchesPerUser` | `32` | Live streams one user can hold at once. A visible page needs three to five |
| `gateway.allowedHosts` | `[]` | `Host` headers accepted besides the host of `publicUrl` |

### Management cluster

| Value | Default | Meaning |
|---|---|---|
| `gateway.cluster.name` | `default` | Internal name of the management cluster |
| `gateway.cluster.displayName` | `Management cluster` | Name shown in the console |
| `gateway.beskar7Namespace` | `capb7-system` | Namespace of the Beskar7 controller. It must exist when you install the chart |
| `gateway.componentNamespaces` | `[capi-system, capi-kubeadm-bootstrap-system, capi-kubeadm-control-plane-system]` | Namespaces of further controllers that the Components tab shows. They must exist if `rbacProfiles.bindings.components` or `rbacProfiles.bindings.logs` is set. Who has the `logs` profile can read the log of every Pod in them with kubectl |

### Metrics

The Metrics tab needs a Prometheus server that already collects Beskar7's
metrics ([install guide](install.md#metrics-optional)).

| Value | Default | Meaning |
|---|---|---|
| `gateway.prometheus.url` | `""` | Base URL of the server, without credentials or a query. Empty shows no metrics. A port other than 443 or 6443 needs an entry in `networkPolicy.extraGatewayEgress` |
| `gateway.prometheus.selector` | `""` | Label matchers that pick this cluster on a server that collects several: `cluster="prod"` |
| `gateway.prometheus.token.existingSecret` | `""` | Secret with a bearer token, in Forge's namespace. Needs an `https://` URL |
| `gateway.prometheus.token.key` | `token` | Key of the token in that Secret |
| `gateway.prometheus.caBundle.configMap` | `""` | ConfigMap with PEM certificates of a private CA, in Forge's namespace. Trusted for Prometheus only, besides the public CAs |
| `gateway.prometheus.caBundle.key` | `ca.crt` | Key of the certificates in that ConfigMap |

### Access

| Value | Default | Meaning |
|---|---|---|
| `rbacProfiles.create` | `false` | Create Forge's roles. The bindings below need it, and so does granting them on the Users page |
| `rbacProfiles.bindings.viewer` | `[]` | Groups that read the inventory and events |
| `rbacProfiles.bindings.operator` | `[]` | Groups that also edit machines, templates and clusters |
| `rbacProfiles.bindings.configuration` | `[]` | Groups that open the Configuration page |
| `rbacProfiles.bindings.components` | `[]` | Groups that open the Components tab |
| `rbacProfiles.bindings.logs` | `[]` | Groups that read the logs of the controllers, which name objects of all namespaces. For operators of the management cluster only: [read this first](install.md#4-grant-access). The Users page does not grant it |
| `rbacProfiles.bindings.metrics` | `[]` | Groups that open the Metrics tab |
| `rbacProfiles.bindings.provisioner` | `[]` | Groups that may use guided provisioning, in every namespace. They also need create and delete on Secrets, which [you grant yourself](install.md#4-grant-access) |
| `rbacProfiles.bindings.access` | `[]` | Groups that grant and revoke these profiles on the Users page. As strong as a cluster administrator |
| `rbacProfiles.bindings.accounts` | `[]` | Groups that manage local accounts on the Users page. Only in `local` mode |

Write the groups without the prefix. Read [Grant access](install.md#4-grant-access)
first: some profiles allow more with kubectl than the console shows.

### Network

| Value | Default | Meaning |
|---|---|---|
| `service.type` | `ClusterIP` | Type of the console's Service |
| `service.port` | `80` | Port of the console's Service |
| `ingress.enabled` | `false` | Create an Ingress for the host of `publicUrl` |
| `ingress.className` | `""` | Ingress class. Empty uses the cluster's default |
| `ingress.annotations` | `{}` | Annotations of the Ingress. Raise the [read and send timeouts](install.md#3-install-the-chart) here |
| `ingress.tls.secretName` | `""` | Required with the Ingress. Secret with its TLS certificate |
| `networkPolicy.enabled` | `true` | Create NetworkPolicies for the frontend and the gateway |
| `networkPolicy.ingressFrom` | `[]` | Who may reach the frontend, as `from` entries of a NetworkPolicy. Empty allows everybody |
| `networkPolicy.gatewayEgressCIDRs` | `[]` | Address ranges the gateway may reach on ports 443 and 6443, a single address as `192.0.2.10/32`. Empty allows all. List the [API server's endpoints](install.md#network-policy), not its Service address |
| `networkPolicy.extraGatewayEgress` | `[]` | More `egress` entries for the gateway, such as an identity provider on another port |

### Gateway Deployment

| Value | Default | Meaning |
|---|---|---|
| `gateway.image.repository` | `forge-gateway` | Image name, after `global.imageRegistry` |
| `gateway.image.tag` | `""` | Empty uses the chart's `appVersion` |
| `gateway.image.digest` | `""` | `sha256:...`. Used instead of the tag when set |
| `gateway.image.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never` |
| `gateway.replicas` | `1` | Only `1` is accepted: sessions live in the gateway's memory ([ADR-0005](../adr/0005-sessions.md)) |
| `gateway.logLevel` | `info` | `debug`, `info`, `warn` or `error`. [Audit records](install.md#audit-records) are written at every level |
| `gateway.shutdownDelaySeconds` | `5` | How long a stopping gateway keeps serving, so that proxies turn to the new one. Whole seconds, 0 to 120 |
| `gateway.terminationGracePeriodSeconds` | `30` | Must exceed `gateway.shutdownDelaySeconds` plus 15 |
| `gateway.resources` | `{requests: {cpu: 50m, memory: 128Mi}, limits: {memory: 512Mi}}` | The memory limit fits the gateway's own limits ([performance](../performance.md)); lower it with care |
| `gateway.podAnnotations` | `{}` | Annotations of the Pod |
| `gateway.nodeSelector` | `{}` | As in a Pod |
| `gateway.tolerations` | `[]` | As in a Pod |
| `gateway.affinity` | `{}` | As in a Pod |
| `gateway.serviceAccount.create` | `true` | Create the ServiceAccount. It is the one that may impersonate users |
| `gateway.serviceAccount.name` | `""` | Empty uses the chart's name for it. Required when `create` is `false` |
| `gateway.serviceAccount.annotations` | `{}` | Annotations of the ServiceAccount the chart creates |

### Frontend Deployment

| Value | Default | Meaning |
|---|---|---|
| `frontend.image.repository` | `forge-frontend` | Image name, after `global.imageRegistry` |
| `frontend.image.tag` | `""` | Empty uses the chart's `appVersion` |
| `frontend.image.digest` | `""` | `sha256:...`. Used instead of the tag when set |
| `frontend.image.pullPolicy` | `IfNotPresent` | `Always`, `IfNotPresent` or `Never` |
| `frontend.replicas` | `2` | Scales freely |
| `frontend.resources` | `{requests: {cpu: 20m, memory: 32Mi}, limits: {memory: 128Mi}}` | As in a container |
| `frontend.podAnnotations` | `{}` | Annotations of the Pods |
| `frontend.nodeSelector` | `{}` | As in a Pod |
| `frontend.tolerations` | `[]` | As in a Pod |
| `frontend.affinity` | `{}` | As in a Pod |

## Gateway flags

You need these only if you run the gateway without the chart, or change the
plain manifests. With the chart, set the value in the last column instead.

A flag wins over its environment variable, and the variable over the default,
even when it is set to an empty value: remove a variable to get the default.
Flags without a variable can be set on the command line only. Durations are
written like `90s`, `15m` or `12h`.

### Server

| Flag | Variable | Default | Meaning | Chart value |
|---|---|---|---|---|
| `--listen` | `FORGE_LISTEN` | `:8080` | Address the gateway serves on, without TLS | fixed: `:8080` |
| `--health-listen` | `FORGE_HEALTH_LISTEN` | `""` | Second address that serves only `/healthz` and `/readyz`. Empty for none | fixed: `:8081` |
| `--shutdown-delay` | none | `0s` | How long to keep serving after SIGTERM | `gateway.shutdownDelaySeconds` |
| `--allowed-origins` | `FORGE_ALLOWED_ORIGINS` | `""` | Comma-separated browser origins. Empty uses the origin of the redirect URL; without one the gateway does not start | `publicUrl` |
| `--allowed-hosts` | `FORGE_ALLOWED_HOSTS` | `""` | Comma-separated `Host` headers accepted besides the hosts of the allowed origins | `gateway.allowedHosts` |
| `--log-level` | `FORGE_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Anything else counts as `info` | `gateway.logLevel` |
| `--version` | none | `false` | Print the version and exit | none |

### Management cluster

| Flag | Variable | Default | Meaning | Chart value |
|---|---|---|---|---|
| `--kubeconfig` | `KUBECONFIG` | `""` | One kubeconfig file. Empty uses the Pod's service account | none |
| `--kube-context` | `FORGE_KUBE_CONTEXT` | `""` | Context in that file. Needs `--kubeconfig` | none |
| `--cluster-name` | `FORGE_CLUSTER_NAME` | `default` | Internal name of the cluster | `gateway.cluster.name` |
| `--cluster-display-name` | `FORGE_CLUSTER_DISPLAY_NAME` | `Management cluster` | Name shown in the console | `gateway.cluster.displayName` |
| `--beskar7-namespace` | `FORGE_BESKAR7_NAMESPACE` | `capb7-system` | Namespace of the Beskar7 controller | `gateway.beskar7Namespace` |
| `--component-namespaces` | `FORGE_COMPONENT_NAMESPACES` | `capi-system,capi-kubeadm-bootstrap-system,capi-kubeadm-control-plane-system` | Comma-separated namespaces of further controllers | `gateway.componentNamespaces` |
| `--rbac-profile-prefix` | `FORGE_RBAC_PROFILE_PREFIX` | `""` | Name prefix of the chart's ClusterRoles, for the Users page. Empty turns granting off | set with `rbacProfiles.create` |

### Sign-in

| Flag | Variable | Default | Meaning | Chart value |
|---|---|---|---|---|
| `--auth-mode` | `FORGE_AUTH_MODE` | `oidc` | `oidc`, `local` or `dev`. `dev` signs everybody in as one fixed user, and is refused unless `--listen` is a loopback address | `gateway.auth.mode` |
| `--oidc-issuer-url` | `FORGE_OIDC_ISSUER_URL` | `""` | Required in `oidc` mode. `https://`, or `http://` on the loopback address | `gateway.oidc.issuerUrl` |
| `--oidc-client-id` | `FORGE_OIDC_CLIENT_ID` | `""` | Required in `oidc` mode | `gateway.oidc.clientId` |
| `--oidc-redirect-url` | `FORGE_OIDC_REDIRECT_URL` | `""` | Required in `oidc` mode. Absolute URL that ends in `/auth/callback` | `gateway.oidc.redirectUrl` |
| `--oidc-token-auth-method` | `FORGE_OIDC_TOKEN_AUTH_METHOD` | `auto` | `auto`, `basic` or `post` | `gateway.oidc.tokenAuthMethod` |
| `--oidc-ca-file` | `FORGE_OIDC_CA_FILE` | `""` | PEM file with CAs trusted for the identity provider only | `gateway.oidc.caBundle` |
| `--oidc-scopes` | `FORGE_OIDC_SCOPES` | `""` | Comma-separated. Empty uses `openid,profile,email,offline_access` | `gateway.oidc.scopes` |
| `--oidc-username-claim` | `FORGE_OIDC_USERNAME_CLAIM` | `email` | Claim that becomes the user name | `gateway.oidc.usernameClaim` |
| `--oidc-username-prefix` | `FORGE_OIDC_USERNAME_PREFIX` | `forge:` | Prefix of user names, in every mode | `gateway.oidc.usernamePrefix` |
| `--oidc-groups-claim` | `FORGE_OIDC_GROUPS_CLAIM` | `groups` | Claim that holds the groups | `gateway.oidc.groupsClaim` |
| `--oidc-groups-prefix` | `FORGE_OIDC_GROUPS_PREFIX` | `forge:` | Prefix of groups, in every mode | `gateway.oidc.groupsPrefix` |
| `--oidc-allowed-groups` | `FORGE_OIDC_ALLOWED_GROUPS` | `""` | Comma-separated groups passed to Kubernetes, in every mode. Empty passes all | `gateway.oidc.allowedGroups` |
| `--local-accounts-file` | `FORGE_LOCAL_ACCOUNTS_FILE` | `""` | Required in `local` mode, refused in the others. The account file | `gateway.localAccounts.existingSecret` |
| `--local-accounts-secret` | `FORGE_LOCAL_ACCOUNTS_SECRET` | `""` | `namespace/name` of the Secret with that file, for the Users page. Empty turns managing accounts off | `gateway.localAccounts.existingSecret` |
| `--local-accounts-key` | `FORGE_LOCAL_ACCOUNTS_KEY` | `accounts.yaml` | Key of the file in that Secret | `gateway.localAccounts.key` |
| `--dev-user` | `FORGE_DEV_USER` | `""` | Required in `dev` mode. User name without the prefix | none |
| `--dev-groups` | `FORGE_DEV_GROUPS` | `""` | Comma-separated groups of that user, without the prefix | none |
| `--dev-insecure-cookies` | none | `false` | Cookies without the `Secure` attribute. Refused outside `dev` mode | none |

### Sessions and limits

| Flag | Variable | Default | Meaning | Chart value |
|---|---|---|---|---|
| `--session-max-lifetime` | none | `12h` | Longest life of a session. `0` uses the default | `gateway.sessions.maxLifetime` |
| `--session-idle-timeout` | none | `1h` | Time without user input that ends a session. `0` turns it off | `gateway.sessions.idleTimeout` |
| `--max-sessions` | none | `10000` | Sessions kept at once, for all users. `0` uses the default | `gateway.sessions.maxSessions` |
| `--max-watches-per-user` | none | `32` | Live streams one user can hold at once. `0` uses the default | `gateway.maxWatchesPerUser` |

### Metrics

| Flag | Variable | Default | Meaning | Chart value |
|---|---|---|---|---|
| `--prometheus-url` | `FORGE_PROMETHEUS_URL` | `""` | Base URL of the Prometheus server. Empty shows no metrics | `gateway.prometheus.url` |
| `--prometheus-selector` | `FORGE_PROMETHEUS_SELECTOR` | `""` | Label matchers that pick this cluster. Refused without a URL | `gateway.prometheus.selector` |
| `--prometheus-ca-file` | `FORGE_PROMETHEUS_CA_FILE` | `""` | PEM file with CAs trusted for Prometheus only. Refused without a URL | `gateway.prometheus.caBundle` |

## Gateway variables without a flag

The two secrets have no flag, so that they do not show up in the process list.

| Variable | Meaning | Chart value |
|---|---|---|
| `FORGE_OIDC_CLIENT_SECRET` | Client secret of a confidential client | `gateway.oidc.clientSecret` |
| `FORGE_PROMETHEUS_TOKEN` | Bearer token for Prometheus. Needs an `https://` URL | `gateway.prometheus.token` |
| `FORGE_MEMORY_LIMIT` | Memory limit of the container in bytes. The gateway tries to stay below four fifths of it | `gateway.resources` |
| `GOMEMLIMIT` | Go's own memory limit. When set, `FORGE_MEMORY_LIMIT` is ignored | none |

## Gateway command

`forge-gateway hash-password` prints the hash of a password for the
[account file](install.md#without-an-identity-provider-local-accounts). It takes
no flags.

## Frontend variables

The frontend image reads these at its start. The chart sets both.

| Variable | Default | Meaning |
|---|---|---|
| `FORGE_GATEWAY_UPSTREAM` | `forge-gateway:8080` | Host and port of the gateway |
| `FORGE_LISTEN_PORT` | `8080` | Port the frontend serves on |
