# 0008: No interactive console until Beskar7 provides a backend

- Status: Accepted
- Date: 2026-12-11

## Context

Beskar7 (through v0.14.0 and `main` at `c3156a8`) has no serial-over-LAN, Redfish console, KVM, VNC, SSH or virtual media support. Its Redfish client reads system information and handles power, PXE boot override and reset only, all owned by the controllers.

## Decision

- Forge does not ship a terminal or remote console and does not open Redfish or SSH sessions itself. A gateway that held BMC credentials and opened console sessions would bypass Beskar7's credential and address allow-list model and could conflict with reconciliation.
- `SystemService.GetCapabilities` reports `console.serial` and `console.graphical` as unavailable with the reason.
- The console broker design (single-use tickets, per-session authorization bound to resource UID and user, idle and absolute timeouts, origin checks, backpressure) is documented in `docs/architecture/console.md` for when an upstream capability exists.

## Consequences

- Validation scenario H is recorded as not applicable, not passed.
- Upstream dependency: a Beskar7 console API (for example serial-over-LAN through the BMC with controller-owned credentials).
