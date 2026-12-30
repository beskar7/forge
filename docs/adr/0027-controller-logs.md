# 0027: Controller logs: read as the user, cleaned line by line, for a small group

- Status: Accepted
- Date: 2026-12-30

## Context

Component health ([ADR-0017](0017-component-health.md)) says that a controller restarts, but not why. For that an operator needs kubectl. Forge should show the recent log of the Beskar7 and Cluster API controllers, and follow it live ([beskar7/beskar7#554](https://github.com/beskar7/beskar7/issues/554)).

A log is unlike anything Forge shows today:

- **It is free text from many sources.** The log calls of Beskar7 v0.17 were searched for this decision. None was found that logs a token, nonce, password or BMC user name, and Beskar7 takes user name, password and query out of the image digest URLs it logs. But when a BMC answers with an error, its whole answer becomes part of the error text and is logged. The reason an inspector gives for a failure is logged too, up to 256 characters of it. What the Cluster API controllers log was not reviewed, and other providers can be configured.
- **It knows no namespaces.** A controller writes about every namespace it watches: names of hosts, machines and clusters, BMC addresses, addresses of clients. Kubernetes has no right to read only the lines about one namespace.
- **The Kubernetes right is wide.** `get` on `pods/log` cannot be limited to one container, and to single Pods only by names that change with every rollout. In a namespace it opens the log of every Pod.

## Decision

### Who may read

The gateway reads as the signed-in user, never with a right of its own. Kubernetes decides.

- **A new profile, `logs`.** A Role with `get` on `pods/log`, and `list` on Deployments and Pods to find them. No existing profile gains the right.
- **A Role in each namespace, not a ClusterRole.** A ClusterRole could later be bound for the whole cluster by mistake. The chart creates the Roles only when `rbacProfiles.bindings.logs` names a group, in the Beskar7 namespace and those of `gateway.componentNamespaces`, which must exist then.
- **Not granted from the Users page.** The page shows who has the profile and says that it is set in the chart's values; the gateway refuses to grant it. The `access` profile gets no `bind` on it, or an existing profile would gain it by a detour.
- **Detours that remain** are documented:
  - With local accounts, a holder of `accounts` can put any account in a group that has `logs`, and a holder of `access` can give themself `accounts` (ADR-0024).
  - Kubernetes lets anyone who may create bindings pass on rights they hold themselves. Whoever has both `access` and `logs` can therefore give `logs` to others in these namespaces with kubectl.
- **What the profile means** is said in the chart, the install guide and the authorization page. It is for operators of the management cluster, not for tenants. The holder
  - learns names and addresses from *all* namespaces;
  - can, with kubectl under the same name, read the log of every Pod in these namespaces. If Forge runs in one of them, that includes its audit records;
  - can, in the same way, read the arguments and environment of Deployments and Pods there, which can hold the credentials of the BMC proxy (ADR-0016), as a holder of `components` can today.

  Namespaces with other workloads, such as `kube-system`, do not belong in `componentNamespaces`.
- **A user who has the right from elsewhere** can use the page as well, without any setting, after the upgrade: cluster administrators, and whoever is bound to the `view` role of Kubernetes in these namespaces. They can read the same logs with kubectl today. Forge does not add a second system of rights.

### Which logs

A request names a Deployment and one of its Pods, or for the search below only the Deployment. The gateway looks them up as the user, checks every Pod that it reads, and refuses unless:

- the namespace is the Beskar7 namespace or in `gateway.componentNamespaces`,
- the Deployment carries a controller label, by the same rule as component health,
- the Pod belongs to that Deployment through its ReplicaSet.

It reads the container `manager`, or the first one if none has that name, as component health does. The user cannot choose another container, and the page names the one it shows. The previous container can be read after a restart. This keeps Forge from becoming a log viewer. It is not a boundary for a user with kubectl.

### What happens to a line

The gateway treats each line as hostile text. The order matters: a character that is removed after the search for secrets could have hidden one from it.

1. **Bounded.** At most 64 KiB of a line are read; the rest is skipped and marked.
2. **Taken apart.** A line that is a JSON object is decoded field by field, with a limit on depth and number of fields. Of a line that was cut, only the complete fields are kept. A repeated field is kept as often as it occurs. Every other line, such as a stack trace, is one text; where it was cut, or is still being written, the last piece goes too if it could be part of a URL or of a secret.
3. **Made harmless.** Terminal sequences, control characters except line break and tab, characters that change the direction of text and invisible ones are removed from names of fields and from values.
4. **Secrets removed.** Everything `SanitizeText` removes: credentials in URLs, bearer tokens, basic authorization. For logs in addition:
   - query and fragment of URLs, which can hold an access key,
   - the whole value, lists and objects included, of a field whose name says that it is a password, passphrase, credential, token, nonce, API or access key, client secret, private key, cookie or authorization; and the same as `name=value`, `name: value` or JSON within a text. Only `true` and `false` stay, and numbers where the name says after that word that they are a count, a time or a duration, which is never believed of a password. The same goes for the value beside such a name, as in `{"name":"BMC_PASSWORD","value":"…"}`. A field called just `secret` stays: in Beskar7's log it names a Secret,
   - JSON web tokens, kubeadm bootstrap tokens and certificate keys by their form,
   - private keys in PEM form, also when encoded in base64 as in a kubeconfig, and lines or values that consist only of a long run of base64. Names of objects and paths can be as long and stay: they lack its mix of characters. A key that begins in one line hides the following ones as long as they look like part of a key, so that a forged beginning cannot hide other lines.
5. **Written anew** from the cleaned parts: time, level, message, and the other fields. A line break within a value is shown as `\n`, so that a value cannot pretend to be a line of its own.
6. **Shortened** to 8 KiB, with a mark.

Container runtimes store a long line in pieces, and the newest lines are counted in pieces. The first line of an answer can therefore be the end of a longer one, without the word that marks a secret. The number of lines does not tell whether that happened. The first line of every answer, a resumed one included, is therefore shown only if it is a complete JSON object or begins as a line of klog or the message of a Go crash does. Otherwise a mark stands in its place.

Whatever was removed as a secret leaves `[redacted]` in its place. The browser shows lines as text: no markup, and nothing in them becomes a link.

**This is not complete, and the page says so,** always, above the log: "Forge removes the forms of secrets it knows. A log can still contain others, and it names objects in all namespaces. Treat it as confidential." R-08 stays open. Rules for known forms are only the second line of defence; the first is that few people have the profile.

An error of the log request itself is reported in fixed words ("not permitted", "no previous container", "the node did not answer"), because the API server's text names the node and its address. Whether a previous container exists, or the current one has not started, is read from the Pod's status and not from the error. With timestamps requested, a line without one comes from the node and not from the controller; it gets fixed words too.

### Reading and following

- **Two calls.** One returns the newest lines, the other is a stream that begins with the newest lines and goes on. Neither can change anything in the cluster.
- **A page of its own** below Diagnostics, opened from the Components tab. The frame of the console keeps three watch streams open on every page, and other pages add up to two; a browser that opens a connection for every call has room for about six (R-11). On a page of its own the log is the fourth.
- **From a host or a machine** a link opens the same page for the Beskar7 controller, limited to the lines that name the object. Only one replica reconciles, but every replica answers the hosts, so the search covers the current Pods of the Deployment, at most five, and names any that it left out. It counts as one read: the Pods are read one after the other and share its limits. Each line says which Pod it is from. A line counts if its fields name the object with its namespace, or if its text has the name as a whole word. The search runs on the cleaned line, or it would answer questions about what was removed. It covers the newest part of each log, and the page says how far back that is, so that "no lines" is not read as "nothing happened". This is a filter and not a permission: it needs the same profile. It is not followed live at first.
- **Text filter** in the browser, over the lines that are loaded. What the user types there is not sent.
- **Pause** closes the stream. Going on resumes after the last line: the API resumes by whole seconds, so the gateway compares the exact times and leaves out lines that were sent, and a gap is marked. The same holds for a tab out of sight for 30 seconds, for a stream that ended, and for a Pod that was replaced, where the page offers the new one.
- **Only the newest file.** Kubernetes serves the newest log file of a container only. When an answer has fewer lines than asked for, the page says that older ones may be in a rotated file, or that long lines were counted several times.

### Limits

| What | Limit |
|---|---|
| Lines of one answer | 500 by default, 2,000 at most, and 1 MiB |
| Read from the API server for one answer | 16 MiB and 20 seconds for all attempts together, of which the first gets at most 12 MiB and 12 seconds |
| Reads at once of one user, of all users | 1 and 3. More are refused at once |
| Stream | 10 minutes, then the browser resumes |
| Streams of one user, of all users | 2 and 20, counted in the totals for watch streams as well |
| Lines of a stream | 200 a second on average, after up to 2,000 at once at the start; what is above is dropped before it is cleaned, and the number is shown |
| A quiet stream | A sign of life every 20 seconds, for proxies that cut silent connections |
| A client that does not read | The stream ends after 30 seconds. The gateway holds at most 1 MiB for each |
| Lines in the browser | The newest 5,000 |

**The newest lines, not the oldest.** Kubernetes sends the lines asked for beginning with the oldest, so a read that stops at a limit misses the newest, and so does the byte limit of its API. If the gateway reaches a limit before the end, it asks again for far fewer lines, and if that fails too it says that the newest lines could not be reached. It never shows a cut read as the current state.

**A withdrawn right.** Kubernetes checks `pods/log` only when the stream opens. The gateway therefore asks it again every minute whether the user still has the right, and ends the stream if not or if there is no answer. So a removed binding ends a stream after about a minute. A group removed at the identity provider can stay in the session longer, as everywhere in Forge (T-20).

**Places of their own.** The gateway works on 12 ordinary calls at once, for all users. Log reads can be slow, so they have their own small number, and three of them cannot stall the console.

The end of a session ends its streams, as for watches (T-20). A log that scrolls by is not user input and does not keep a session alive. The gateway needs no new network access: the API server fetches the log from the node.

### An audit record for each opened log

Reads are not recorded otherwise ([ADR-0021](0021-audit.md)), and the diagnostic export has no record ([ADR-0026](0026-diagnostic-export.md)), because it is a number of ordinary reads that the browser puts together. A log is different: it is one call that the gateway serves itself and that cannot be avoided in Forge, and its content crosses namespaces.

The record is written when Kubernetes has accepted the request and before the first line is sent, and also when the gateway or Kubernetes refuses it. It has the user, namespace, Deployment, the Pod or Pods, whether it was the previous container or a stream, the object whose lines were asked for, and the outcome. Text that is no valid name is recorded as `(invalid)`. It has no lines and no filter text. A request turned away because of too many open ones leaves none, as for every other call. A resumed stream leaves a record of its own. The gateway writes no lines to its own log, not even when cleaning fails: the line is then left out and counted.

This adds to ADR-0021, which records changes and sessions only. Its records and request IDs do not cover streams or calls without side effects, so both log calls get them explicitly.

### Not in the diagnostic export, not kept

- **Logs do not enter the diagnostic export.** That file is made to leave the site. It consists of listed fields and replaces the names Forge knows; a log is free text with names from namespaces the user may not even read. A later change needs its own decision.
- **There is no download button.** A user can select and copy lines, and the notice above stays true.
- **Nothing is stored.** The gateway keeps no lines after a call; the browser keeps them in memory until the page is left. The log of a deleted Pod and rotated files are out of reach. For a history, use a log system.

## Consequences

- An installation that sets nothing gets no new role. Who already may read these logs in Kubernetes sees the page; for the others Components explains what is missing.
- The rules for secrets grow a part that only logs use. The JSON decoding and the patterns run on hostile input of any size, so they are tested with random input and with a time limit. Go's patterns run in linear time.
- Some harmless values are hidden, for example a field called `token` that holds a name. That is the safe mistake.
- Each stream holds a connection on the gateway, the API server and the node.
- The limiter knows streams by the name `Watch` today, and ends other calls after 90 seconds. It has to learn the log stream, and the watch limits have to be shared between services.
- The chart binds a profile it does not know for the whole cluster. `logs` has to be excepted there, and a test checks that no ClusterRoleBinding for it is ever rendered.
- Tests plant every known form of a secret, plain, escaped, split over lines, cut by a limit, and with terminal sequences and invisible characters inside, and expect none in an answer; terminal sequences, forged lines and endless lines; Pods outside the allowed namespaces, without a controller label and of another Deployment; a user without the right, and one who loses it during a stream; every limit, and that a read which hits one still shows the newest lines or says that it cannot; the end of a session; and that no line reaches the gateway's own log.
- The limits are estimates. They are to be compared with real logs in the lab before the feature is released, and changed here if they do not fit.
- The threat model gets an entry for logs, and T-07, T-10, T-15, T-18 and R-08 are updated with the implementation.

## Alternatives

- **Add the right to `components`.** One profile less, but everyone who may see whether a controller runs would read its log after an upgrade.
- **Read with a right of the gateway, after a check of its own.** Users would need no right on `pods/log`, and kubectl would not open the other Pods. But the gateway would hold a right to read logs in these namespaces for good, and Forge would have a permission of its own that Kubernetes does not know. Metrics work that way (ADR-0018) only because Prometheus does not know the user.
- **Show only known messages.** A list as for the export would be safe, but the messages of every controller and version would have to be listed, and the unexpected line is the one an operator looks for.
- **Limit lines to the namespaces the user may read.** Many lines name no namespace, or name one only in an error text. The limit would look like a boundary without being one.
- **A link to an existing log system.** It has history and search. It can be added later beside this; many small installations have none.
