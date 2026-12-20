# syntax=docker/dockerfile:1.24@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89
# Forge frontend image: the Angular build served by unprivileged nginx, which
# also applies the Content-Security-Policy and proxies the gateway paths.
# Build context: the frontend/ directory.

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /src
COPY package.json package-lock.json ./
# Install scripts stay disabled: no dependency code runs at install time.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npx ng build --configuration production \
 && sh -c '! grep -Eiq "<script[^>]*>[^<]+</script>|\son[a-z]+=" dist/frontend/browser/index.html'

# Mainline nginx (the branch nginx recommends, carrying the latest fixes),
# slim variant: no curl, XML/XSLT or image libraries.
FROM nginxinc/nginx-unprivileged:1.31-alpine-slim@sha256:a8cb0f33d51fa107c96fd2bd3a71aaf564ec131e9d2bdf8700944f0ed8b170d7
# Pick up Alpine security fixes released after the base image.
USER root
RUN apk upgrade --no-cache && rm -f /usr/share/nginx/html/*.html
# The image renders /etc/nginx/templates/*.template with envsubst at start.
ENV FORGE_GATEWAY_UPSTREAM=forge-gateway:8080 \
    FORGE_LISTEN_PORT=8080 \
    NGINX_ENVSUBST_FILTER=^FORGE_
COPY --chown=101:101 nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --chown=101:101 nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --chmod=0755 nginx/15-forge-ipv6.envsh /docker-entrypoint.d/15-forge-ipv6.envsh
COPY --from=build --chown=101:101 /src/dist/frontend/browser /usr/share/nginx/html
USER 101
EXPOSE 8080
LABEL org.opencontainers.image.title="forge-frontend" \
      org.opencontainers.image.description="Beskar7 Forge web console" \
      org.opencontainers.image.licenses="Apache-2.0"
