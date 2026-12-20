#!/usr/bin/env bash
# Builds forge-airgap-<version>.tar.gz in <dir>: both images (docker save),
# the chart package, the plain manifests, the kustomize layout and a README,
# with SHA256SUMS. The images ghcr.io/beskar7/forge-{gateway,frontend}:<version>
# must be in the local Docker image store and <dir>/forge-<version>.tgz must
# exist. Run by the release workflow; works locally the same way.
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1:?usage: airgap-bundle.sh <version> <dir>}
dir=${2:?usage: airgap-bundle.sh <version> <dir>}
name=forge-airgap-$v
registry=ghcr.io/beskar7
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
b=$work/$name
mkdir -p "$b/images" "$b/chart" "$b/manifests" "$b/kustomize"

for img in forge-gateway forge-frontend; do
  docker save -o "$b/images/$img-$v.tar" "$registry/$img:$v"
done
cp "$dir/forge-$v.tgz" "$b/chart/"
cp deploy/base/forge.yaml "$b/manifests/forge.yaml"
cp -r deploy/base deploy/overlays "$b/kustomize/"
cp docs/operations/install.md "$b/INSTALL.md"

cat > "$b/README.md" <<EOF
# Beskar7 Forge $v without internet access

This bundle holds everything Forge needs from the internet: two images, the
chart, plain manifests and a kustomize layout. Forge itself makes no calls to
the internet.

SHA256SUMS finds files that were damaged on the way. It is part of the bundle,
so it says nothing about who made the bundle. That is what the attestation of
forge-airgap-$v.tar.gz is for: check it with the GitHub CLI where you
download the bundle, before you take it across ("Without internet access" in
INSTALL.md). Then, here:

    sha256sum -c SHA256SUMS

## 1. Push the images to your registry

With Docker (or podman load / skopeo copy docker-archive:...):

    docker load -i images/forge-gateway-$v.tar
    docker load -i images/forge-frontend-$v.tar
    docker tag $registry/forge-gateway:$v registry.example.com/beskar7/forge-gateway:$v
    docker tag $registry/forge-frontend:$v registry.example.com/beskar7/forge-frontend:$v
    docker push registry.example.com/beskar7/forge-gateway:$v
    docker push registry.example.com/beskar7/forge-frontend:$v

Each push prints a digest; pin it with gateway.image.digest and
frontend.image.digest (Helm) or digest: in a kustomize images entry.

## 2. Install, one of

- Helm: helm install forge chart/forge-$v.tgz -n forge --create-namespace
  -f values.yaml, with global.imageRegistry set to your registry
  (registry.example.com/beskar7).
- Kustomize: edit kustomize/overlays/example (registry, host, identity
  provider) and run kubectl apply -k kustomize/overlays/example. If you copy
  the overlay elsewhere, copy kustomize/base with it or fix its resources path.
- Manifests: edit manifests/forge.yaml (images, host, identity provider) and
  run kubectl apply -f manifests/forge.yaml.

INSTALL.md, the install guide of this release, describes the values, the
identity provider, local accounts and the RBAC for users. Its links point
into the repository and need a connection.
EOF

(cd "$b" && find . -type f | LC_ALL=C sort | sed 's#^\./##' | xargs sha256sum) > "$work/sums"
mv "$work/sums" "$b/SHA256SUMS"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$work" -cf - "$name" | gzip -n > "$dir/$name.tar.gz"
echo "wrote $dir/$name.tar.gz"
