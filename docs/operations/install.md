# Installing Forge

Forge runs in the management cluster next to Beskar7 and Cluster API. It
needs an OIDC provider, TLS at the ingress, and RoleBindings for the people
who use it. Forge images are not published: build them and push them to a
registry your cluster can pull from.

## 1. Build and push the images

```bash
docker build -t registry.example.com/beskar7/forge-gateway:0.1.0 gateway
docker build -t registry.example.com/beskar7/forge-frontend:0.1.0 frontend
docker push registry.example.com/beskar7/forge-gateway:0.1.0
docker push registry.example.com/beskar7/forge-frontend:0.1.0
```

Both images run as non-root with read-only root filesystems and pass the
`restricted` Pod Security Standard. Prefer pinning by digest
(`gateway.image.digest`, `frontend.image.digest`).

## 2. Register the OIDC client

Create a client in your IdP:

- Redirect URI: `https://<forge-host>/auth/callback`
- Grant: authorization code with PKCE (S256)
- Scopes: `openid profile email offline_access`, plus a `groups` claim in the
  ID token
- Confidential or public. For a confidential client, store the secret:

```bash
kubectl -n forge create secret generic forge-oidc --from-literal=client-secret='<secret>'
```

## 3. Install the chart

```yaml
# values.yaml
publicUrl: https://forge.example.com
global:
  imageRegistry: registry.example.com/beskar7
gateway:
  oidc:
    issuerUrl: https://idp.example.com/realms/platform
    clientId: forge
    clientSecret:
      existingSecret: forge-oidc
ingress:
  enabled: true
  className: nginx
  tls:
    secretName: forge-tls
```

```bash
helm install forge charts/forge -n forge --create-namespace -f values.yaml
```

The chart refuses to render without `publicUrl` (https only), the issuer and
the client ID, and refuses an Ingress without TLS. The gateway refuses to
start if the issuer cannot be discovered.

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
```

`viewer` reads the Beskar7 and Cluster API inventory and events. `operator`
also edits machines, machine templates, clusters, MachineDeployments and
MachineHealthChecks. Neither grants PhysicalHost or pool writes: those choose
BMC endpoints and boot images and belong in a role you define deliberately.
Neither grants Secrets; Forge never reads them.

## What the gateway itself may do

- Impersonate users and groups (cluster-wide; Kubernetes cannot restrict
  impersonation by name prefix, so the gateway enforces the prefixes and
  rejects `system:` identities).
- List Deployments in the Beskar7 namespace, for version reporting.
- Discovery and OpenAPI reads, which every authenticated identity has.

It has no other rights. Keep its namespace free of other workloads.

## Network policy

Enabled by default: the frontend accepts port 8080 and talks only to the
gateway and DNS; the gateway accepts only the frontend and talks to ports 443
and 6443 (narrow with `networkPolicy.gatewayEgressCIDRs`) and DNS. Restrict
the frontend's sources with `networkPolicy.ingressFrom`.

## Sessions and replicas

Sessions live in gateway memory. One gateway replica is the default; with
more, enable session affinity at the ingress. A gateway restart signs
everyone out.
