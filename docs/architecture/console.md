# Console and terminal

Beskar7 provides no interactive console mechanism ([ADR-0008](../adr/0008-console.md)). Forge therefore ships no terminal: the contract has no console RPC, the frontend has no terminal dependency, and `GetCapabilities` reports `console.serial` and `console.graphical` as unavailable with the reason.

## Design for a future backend

This section is a design only; none of it is implemented. When Beskar7 offers a console API, Forge will broker it as follows:

- Capability discovery per host through `GetCapabilities`.
- A unary `CreateConsoleTicket` RPC authorizes the user against a dedicated subresource with a SubjectAccessReview and returns a single-use, 30-second ticket bound to session, user, host UID and console type. Like every RPC it passes the session, origin and CSRF checks, and the audit interceptor records it ([gateway.md](gateway.md#audit)).
- The browser opens a same-origin WebSocket presenting the ticket in the first message, never in the URL. The gateway validates origin and `Host`, consumes the ticket and re-checks authorization.
- Sessions have idle and absolute timeouts, per-user and global connection limits, message size limits and output backpressure, close on session end or revocation, and are audited.
- Terminal output is rendered with xterm.js with OSC 52 clipboard writes and hyperlink handlers disabled.
- BMC credentials stay in the cluster; the gateway never reads them.
