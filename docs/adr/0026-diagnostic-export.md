# 0026: Diagnostic export: built in the browser, from a list of what may leave

- Status: Proposed
- Date: 2026-12-28

## Context

Someone who asks for help with a host or a machine has to collect versions, objects, conditions and events by hand, and then has to find the secrets in them before sharing. Forge should produce one file for that ([beskar7/beskar7#553](https://github.com/beskar7/beskar7/issues/553)).

A file that is meant to be shared is not a page. What a page shows stays with a user who may read it anyway. The file goes to people without access to the cluster, often in public. So the redaction that is enough for a page is not enough here:

- It works on objects as a whole and hides what it knows to be secret. Commands in a KubeadmConfig and the variables of a cluster topology are shown as they are (R-08).
- It removes a user name and password from URLs in messages, but leaves the query, and leaves URLs in the fields of an object alone. The address of an image can carry an access key in its query (a pre-signed URL).
- Names, addresses, MAC addresses and serial numbers are no secrets to a user of Forge, but they describe the site.

## Decision

### Built in the browser

The console builds the file from calls it can already make. There is no new RPC, no new right and no job on the gateway.

- The rules that find problems and give advice are part of the frontend (`features/diagnostics/problems.ts`). A gateway that built the file would need a second copy of them.
- The gateway reads as the signed-in user and redacts, as for every page. The file cannot contain more than the user can read in Forge, by construction and not by a check.
- Nothing is uploaded, and nothing is kept on the gateway.

### A list of what may leave

An object enters the file field by field, from a list per kind. A field that is not on the list is left out, so a new field of Beskar7 or Cluster API stays out until somebody has looked at it.

- **Kinds:** PhysicalHost, PhysicalHostPool, Beskar7Machine, Beskar7MachineTemplate, Beskar7Cluster, Cluster, Machine. Of a bootstrap configuration or control plane that they refer to, only the reference. Of a Secret, only its name, as the object that refers to it has it.
- **Never:** topology variables, bootstrap and control plane specs, and the values of annotations and labels, other than those in a short list that Forge itself interprets. The other keys are listed without values.
- **URLs** lose user name, password, query and fragment, wherever they are.
- **Messages** of conditions and events, and failure messages, stay: without them the file is of little use. They have been through the gateway's redaction, and go through the URL rule again.

What was left out is counted and named in the file, with the reason: not on the list, not permitted, not served, or over a limit. A part that could not be read never looks empty.

### Names replaced by default

Names of objects, namespaces and nodes, host names, IP and MAC addresses, serial numbers and disk identifiers are replaced by placeholders such as `host-1` or `ip-3`. The same value gets the same placeholder everywhere in the file, in messages too, so that relations stay visible. The placeholders are made for each export and the file does not contain the originals. A switch turns this off, for a helper who works at the same site.

Known values are replaced in all text, longest first; addresses are also found by their form. This cannot be complete: a name that occurs only within a controller's message is not known to Forge. The dialog says so.

### One JSON file

One JSON document with a format version, readable in any editor and searchable. An archive would have to be unpacked before anybody could look for a secret in it. It contains: how it was made and its scope; versions and capabilities; the problems found, with advice; the objects; their events; component health; the manager's parsed flags; and what was left out. It does not contain who made it.

### Scope, limits and preview

- From Diagnostics: the namespace that is selected, or all of them. From a host or a machine: that object and what belongs to it (host, machines, cluster, template).
- At most 500 objects of a kind, 500 events and 5 MB. The objects with problems come first, and a cut is recorded in the file.
- A dialog shows the exact text of the file before the download, how much of what it contains, and that the user should read it before sharing it.

### No audit record

This departs from the issue, which asked for a record of each export. Forge records what can change something, and no reads (ADR-0021). An export is a number of reads and a file written by the browser. A record would depend on the browser reporting itself; a user who wants none can copy the same data from the pages. It would look like a control without being one. The API server's audit log, where it is turned on, has the reads under the user's name.

## Consequences

- No API, chart or permission changes. A user sees the button; what they may not read is named in the file as not permitted.
- The lists of fields need care with each new Beskar7 release, next to the comparison that is made anyway. A field that was forgotten is missing from the file, which is the safe mistake.
- Free text can still hold a secret in a form that nobody foresaw. The preview and the reminder remain necessary, and R-08 stays open. Placeholders reduce what the file tells about a site; they do not make it anonymous.
- Tests plant a secret in every field and message of every kind that the export reads and expect none in the file, and check that a field unknown to the list stays out.
- Problems on more objects than the limit are cut. Selecting a namespace helps.
- Controller logs are not part of it. If they come to the console, their own decision says whether they may enter this file.
- The threat model and the risk register are updated with the implementation.

## Alternatives

- **Built by the gateway.** One place for all redaction, and an audit record would be natural. It needs the problem rules a second time, in Go, or a file without the problems, and a new expensive call to limit. The gateway's redaction still applies to everything the browser gets.
- **Redaction only, without lists.** Less work, and it follows new fields by itself, secrets among them.
- **Placeholders only on request.** Whoever forgets the switch shares the site's names, and a file cannot be called back.
- **An encrypted file for a known recipient.** Forge has no recipient to encrypt for.
