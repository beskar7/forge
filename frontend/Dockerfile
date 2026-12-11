# syntax=docker/dockerfile:1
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

FROM nginxinc/nginx-unprivileged:1.29-alpine@sha256:0c79d56aee561a1d81c63f00eee5fb5fe29279560cdc55e91425133104c7fbe6
# The image renders /etc/nginx/templates/*.template with envsubst at start.
ENV FORGE_GATEWAY_UPSTREAM=forge-gateway:8080 \
    FORGE_LISTEN_PORT=8080 \
    NGINX_ENVSUBST_FILTER=^FORGE_
COPY --chown=101:101 nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY --chown=101:101 nginx/security-headers.conf /etc/nginx/snippets/security-headers.conf
COPY --from=build --chown=101:101 /src/dist/frontend/browser /usr/share/nginx/html
USER 101
EXPOSE 8080
LABEL org.opencontainers.image.title="forge-frontend" \
      org.opencontainers.image.description="Beskar7 Forge web console" \
      org.opencontainers.image.licenses="Apache-2.0"
