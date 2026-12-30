# 0026: Diagnostic export: built in the browser, from a list of what may leave

- Status: Accepted
- Date: 2026-12-28

## Context

Someone who asks for help with a host or a machine has to collect versions, objects, conditions and events by hand, and then has to find the secrets in them before sharing. Forge should produce one file for that ([beskar7/beskar7#553](https://github.com/beskar7/beskar7/issues/553)).

A file that is meant to be shared is not a page. What a page shows stays with a user who may read it anyway. The file goes to people without access to the cluster, often in public. So the redaction that is enough for a page is not enough here:

- It hides what it knows to be secret and shows the rest. Commands in a KubeadmConfig and the variables of a cluster topology are shown as they are (R-08).
- It removes a user name and password from URLs in messages, but leaves the query, and leaves URLs in the fields of an object alone. The address of an image can carry an access key in its query (a pre-signed URL).
- Names, addresses, MAC addresses and serial numbers are no secrets to a user of Forge, but they describe the site.

## Decision

### Built in the browser

The console builds the file from calls it can already make. There is no new RPC, no new right and no job on the gateway.

- The rules that find problems and give advice are part of the frontend (`features/diagnostics/problems.ts`). A gateway that built the file would need a second copy of them.
- The gateway reads as the signed-in user and redacts, as for every page. The file cannot contain more than the user can read in Forge, by construction and not by a check.
- Nothing is uploaded, and nothing is kept on the gateway.

### A list of what may leave

Everything enters the file field by field, from a list per kind of object and per answer of the gateway. A field that is not on the list is left out, so a new field of Beskar7 or Cluster API stays out until somebody has looked at it. The issue wanted the existing redaction and no rules besides it; for the reasons above, the export adds its own on top.

- **Objects:** PhysicalHost, PhysicalHostPool, Beskar7Machine, Beskar7MachineTemplate, Beskar7Cluster, Cluster, Machine and MachineDeployment. MachineSets, health checks, cluster classes and cluster templates are left out at first, to keep the file small; they can be added if helpers ask for them. Of a bootstrap configuration or control plane, only the reference to it.
- **Events:** type, reason, message, count, times, the reporting controller, and the object it is about. Not the event's name or the node that reported it.
- **Answers about versions, health and configuration:** versions, states, counts, times, and the manager's parsed flags. Of an image only the tag. No names of environment variables. No metrics: they describe the installation as a whole and need their own look.

These fields are decided here, because they are easy to get wrong. Where the table says replaced or placeholder, the real value stays when the user turns the placeholders off:

| Field | In the file |
|---|---|
| Topology variables, bootstrap and control plane specs | Never |
| `status.bootstrap` of a host: URL, token and nonce hashes | Never; its times are kept |
| `metadata.uid`, `systemUUID`, machine and boot IDs of a node | Never: they identify a server across files |
| Inspection and cleaning requests, which are free text | Only whether the last one was observed |
| Label and annotation keys | Those that Forge interprets, with a name in them replaced. Of the others only the number |
| Finalizers | Those that Beskar7 and Cluster API put on the exported kinds. Another one can be the cause of a stuck deletion, so it gets a placeholder |
| Label and annotation values | Only of keys that Forge interprets |
| URLs | Without user name, password, query and fragment, each with a marker where there was one |
| Disk links | The identifier of a `by-id` link is replaced: it often holds the serial number. A `by-path` link stays if it names only a local PCI, USB, ATA or NVMe path. Kernel names stay. Other paths, such as `/dev/mapper/…`, are replaced |
| Interface names | Replaced if they contain a MAC address, such as `enx…` |

**Reasons are fixed words.** For a part that could not be read, the file says "not permitted", "not served", "timed out", "failed" or "too many to read", and for an object that something refers to but that was not there "not found", and of a kind that such an object could have named that it is "perhaps incomplete", never the text of the error: that text names the user, or the gateway's service account. The file also says what was left out because of the list or a limit. A part that could not be read never looks empty.

**Problems** go through the same lists. Where Forge builds a message from keys or names, such as the finalizers that hold an object, the export builds it from the cleaned values.

**Text that is kept.** Messages of conditions and events, and failure messages, stay: without them the file is of little use. Every text goes through the export's own rules for the known forms of secrets (credentials and queries in URLs, bearer and basic authorization), whether or not the gateway has cleaned it. Secrets are removed before names are replaced, so that a placeholder cannot hide a URL from its rule.

### Names replaced by default

The issue asked for an option. It is on unless the user turns it off, because a file cannot be called back. The switch is for a helper who works at the same site.

Replaced are the names of objects, namespaces, nodes, pools, Secrets, owners of pre-boot hooks, failure domains, cluster classes and the management cluster; the name, email and groups of the signed-in user; host names, IP and MAC addresses, serial numbers and disk identifiers; selector values; and flags whose value is a name, an address or a URL. In a URL and in a provider ID, the parts are replaced one by one. Of the path of a URL only the last segment stays, in fields and in messages, because it can name a customer or hold a token. The Redfish path of a BMC (`/redfish/v1/…`) stays, apart from names and serial numbers in it.

- **Form.** `<host-1>`, `<ip-3>`: no Kubernetes name can look like that. The numbering is made for each file, and the file has no table of the originals.
- **Fields first.** A field gets the placeholder of its kind. In free text, a name is replaced only as a whole name, in one pass, longest first, in upper or lower case. If objects of several kinds share a name, text gets `<name-1>`, and the object lists that as its alias.
- **What is never touched.** The keys of the format, reasons, enumerated values, versions, and Forge's own advice, so that a host called `ready` does not spoil the file. A message can read oddly then. Labels and annotations are written as a list of key and value, so that a name in a key can be replaced.
- **Addresses** are found by their form too, and compared in one spelling. `0.0.0.0`, `::` and loopback stay, and so does the length of a prefix: they help to find a cause.
- **Serial numbers** that are obviously not real, such as `None` or `To be filled by O.E.M.`, stay. Very short ones are replaced only in their field.
- **Where names come from.** From every object and reference that was read, also those that do not enter the file.

This cannot be complete. A name that occurs only within a message, for example of a deleted object, is not known to Forge and can remain. So can a longer name built from a known one, such as a full DNS name, unless a field has it too.

### One JSON file

One JSON document with a format version, readable in any editor and searchable. An archive would have to be unpacked before anybody could look for a secret in it. It contains how it was made and its scope, versions and capabilities, the problems found with their advice, the objects and their events, component health, the manager's flags, and what was left out.

### Scope, limits and preview

- From Diagnostics: the namespace that is selected, or all of them. From a host or a machine: that object and what belongs to it: the host with its pool, the machines, their template and MachineDeployment, and the cluster with its Beskar7Cluster.
- For a host or a machine, Forge still reads the lists of its namespace, and of the other's namespace where a pool host was claimed from there. The conditions of a cluster name its other machines, and only a name that was read can be replaced. Those objects stay out of the file; it counts the events about them. Until Beskar7 has inspected a pool host, its machine does not say where it is: Forge then looks in the namespaces the pool takes hosts from, or in all of them if it could not read the pool, as far as the user may. A machine that still names a host which no longer names it is found only in the namespaces that were read.
- Lists are read with the paging and limits of the pages. Reading stops after 60 seconds, or when the dialog is closed. What is missing then is named.
- The file has at most 500 objects of a kind and the newest 500 events, those with problems first in both. If it is larger than 5 MB, this goes first: the PCI devices of hosts without a problem, then events, then objects without a problem, then the PCI devices of the other hosts, and last the objects with the least severe problems. It is always valid JSON, and every cut is recorded in it. It has at most the 500 most severe problems, and a text of more than 4,000 characters is shortened, so that a few long messages do not push out the objects.
- A dialog shows the file before the download, and it can be searched. What is shown and what is saved are the same text. Turning the placeholders off builds it again. The file says which way it was made.
- The dialog says: "Known secrets were removed. Names and addresses that Forge knows were replaced. Messages can still contain others. Read the file before you share it." With the placeholders off it says: "Known secrets were removed. Names, addresses, serial numbers and the paths of URLs are in the file as they are. Share it only with people who may know them." It never calls the file safe or anonymous.

### No audit record

This departs from the issue, which asked for a record of each export. Forge records sessions and what can change something, and no reads (ADR-0021). An export is a number of reads and a file written by the browser. A record would depend on the browser reporting itself; a user who wants none can copy the same data from the pages. It would look like a control without being one. The API server's audit log, where it is turned on, has the reads under the user's name, but cannot tell an export from opening pages.

## Consequences

- No API, chart or permission changes. Every user sees the button; what they may not read is named in the file as not permitted.
- Known forms of secrets are now recognised in Go and in TypeScript. Both are tested with the same cases, so that they do not drift apart.
- The lists need care with each new Beskar7 release, next to the comparison that is made anyway. A field that was forgotten is missing from the file, which is the safe mistake.
- Free text can still hold a secret in a form that nobody foresaw, such as `password=…` in a message. R-08 stays open, and the preview and the reminder remain necessary.
- Tests plant a marker in every field that is not on the list and expect none in the file; every known form of a secret in every text that is kept; and known names and addresses in every field and message. One test uses a user who may read only one namespace, and checks that the file does not name them.
- Controller logs are not part of it. If they come to the console, their own decision says whether they may enter this file.
- The threat model and the risk register are updated with the implementation.

Writing this showed some messages that the gateway's redaction missed, on pages too. They were fixed on their own ([#83](https://github.com/beskar7/forge/pull/83)).

## Alternatives

- **Built by the gateway.** One place for all redaction, and an audit record would be natural. It needs the problem rules a second time, in Go, or a file without the problems, and a new expensive call to limit. The gateway's redaction still applies to everything the browser gets.
- **Redaction only, without lists.** Less work, and it follows new fields by itself, secrets among them.
- **Placeholders only on request.** Whoever forgets the switch shares the site's names.
- **An encrypted file for a known recipient.** Forge has no recipient to encrypt for.
