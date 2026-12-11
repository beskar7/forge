# Console and terminal

Beskar7 provides no interactive console mechanism (ADR-0008). Forge therefore ships no terminal, and `GetCapabilities` reports `console.serial` and `console.graphical` as unavailable.

## Design for a future backend

When Beskar7 offers a console API, Forge will broker it as follows:

- Capability discovery per host through `GetCapabilities`.
- A unary `CreateConsoleTicket` RPC (CSRF protected) authorizes the user against a dedicated subresource with SubjectAccessReview and returns a single-use, 30-second ticket bound to session, user, host UID and console type.
- The browser opens a same-origin WebSocket presenting the ticket in the first message, never in the URL. The gateway validates origin, consumes the ticket and re-checks authorization.
- Sessions have idle and absolute timeouts, per-user and global connection limits, message size limits and output backpressure, close on session end or revocation, and are audited.
- Terminal output is rendered with xterm.js with OSC 52 clipboard writes and hyperlink handlers disabled.
- BMC credentials stay in the cluster; the gateway never reads them.
