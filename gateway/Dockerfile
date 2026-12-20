# syntax=docker/dockerfile:1.24@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89
# Forge gateway image: static binary on distroless, non-root, read-only.
# Build context: the gateway/ directory.

FROM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOFLAGS=-trimpath GOTOOLCHAIN=local
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download && go mod verify
COPY . .
ARG VERSION=dev
ARG COMMIT=unknown
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -ldflags "-s -w -buildid= \
      -X github.com/beskar7/forge/gateway/internal/version.Version=${VERSION} \
      -X github.com/beskar7/forge/gateway/internal/version.Commit=${COMMIT}" \
      -o /out/forge-gateway ./cmd/forge-gateway

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/forge-gateway /forge-gateway
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/forge-gateway"]
LABEL org.opencontainers.image.title="forge-gateway" \
      org.opencontainers.image.description="Beskar7 Forge gateway" \
      org.opencontainers.image.licenses="Apache-2.0"
