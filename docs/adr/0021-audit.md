# ADR-0021: Audit: one record per change, matched to the API server's log

Status: accepted (2026-12-12)

## Context

The gateway logged its writes as ordinary log lines. A check against the threat model showed gaps: a log level of `warn` silenced them; changes refused before the write, such as a kind outside the allowlist or an outdated edit, left nothing; sessions that expired ended unrecorded.

Forge has no database (ADR-0009). Its log is as durable as the cluster's log pipeline, and whoever controls the gateway controls it. The Kubernetes API server has an audit log of its own that the gateway cannot change. There each write appears with the gateway's service account and the impersonated user.

## Decision

- **Every call that can change something leaves a record.** This sits in front of all services, not in each of them. A call is exempt only if the API declares it free of side effects, so a new one is covered by default. Streams are not covered; the only one, `Watch`, reads. Dry runs are recorded and marked.
- **Four outcomes.** `success`; `refused`: Forge sent no write; `failed`: the API server refused it, or a dry run did not succeed; `unknown`: no clear answer, so it may have taken effect. The HTTP transport to the API server notes each write it sends and whether it was answered. That decides between the last three, so a lost answer that was tried again, or a handler that crashed, does not read as "failed" or "refused".
- **No values.** An update records which fields changed, not to what. A list too long for a record is reduced to the parts of the object and the number of changes in each. The API server's message for a failed write is left out, because it can quote the object. The reason for a refusal before a write is recorded; it can name other objects, such as the machine that claims a host. For BMC credentials and guided provisioning no message is recorded, and text that is no valid name is recorded as `(invalid)`.
- **Sessions.** Start, end with its reason, changed groups, refused sign-ins, and requests and sign-outs refused by the origin or CSRF check. Records of one session share a reference derived from its ID; the ID itself is never written.
- **A separate stream.** Records go to standard output as JSON, the log to standard error. The log level does not apply to them.
- **One ID in both logs.** The gateway sends its request ID as `Audit-ID`, which the API server uses for its own audit events.
- **No audit page in the console.** Without a store it could show only what one gateway process remembers, and look complete.

## Consequences

- Keeping the records is the operator's task: ship the gateway's output to a store with restricted write access, and turn on API server auditing for proof independent of Forge.
- A record is written after the API server answers. If the gateway is killed in between, only the API server's log has the change. A record that cannot be written is reported in the gateway's log and does not stop the change. If standard output stops being read, changes and sign-ins wait; if it is closed, the gateway exits.
- Restarting the gateway ends all sessions without a record for each.
- Reads, requests and sign-ins that cannot be parsed, requests without a valid session, and requests turned away because the identity provider cannot be reached are not recorded. None of them changes anything.
- Anybody who can reach the sign-in page can cause records. Limit the rate at the ingress, and ship the records so that a flood cannot rotate others away.
- Names and user names are personal data in some places; treat the records accordingly.
