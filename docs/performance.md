# Performance

`make performance-test` measures the console with a large inventory: 1,000
hosts with full inspection reports, 1,000 machines, 100 host pools and 100
clusters in ten namespaces, and an event for every host. It uses the browser
test stack (the production frontend image, the gateway binary and a real API
server, without controllers) and Chromium, and CI runs it on every change.
The inventory is synthetic, and everything runs on one machine, so network
latency and a busy API server come on top.

## Measured

On 2026-12-12, on a 20-core Linux workstation. "Longest block" is the longest
time the page could not react to input.

| What | Time | Longest block |
|---|---|---|
| Open the overview | 0.8 s | 81 ms |
| Open the host list | 1.2 s | 71 ms |
| Open the machine list | 1.3 s | 75 ms |
| Open the pool, template or cluster list | 0.5 s | 63 ms |
| Open a host, pool or cluster | 0.5 s | 62 ms |
| Open Diagnostics | 1.2 s | 65 ms |
| Filter 1,000 hosts to one | 0.1 s | none over 50 ms |
| Sort 1,000 hosts | 0.4 s | 160 ms |
| 100 hosts change at once, until shown | 1.3 s at most | none over 50 ms |
| 15 users load hosts, machines and clusters at once | 2.1 s for the slowest | - |

The test fails above 5 seconds (15 seconds for the 15 users), a block of 500 ms
or 8,000 page elements, and when the gateway needs more memory than the chart allows. These bounds are
wide, so that a slower CI machine passes; they catch a regression in kind, not
a few per cent.

## How the gateway stays within its memory

The gateway keeps no copy of the inventory: every list and watch goes to the
API server with the user's rights. Memory therefore follows the number of
calls worked on and streams open at once.

- **Calls:** 4 per user and 12 in total are worked on; others wait before
  their body is read. A client that does not take its answer within 90 seconds
  is cut off.
- **Watch streams:** 32 per user (`gateway.maxWatchesPerUser`) and 400 in
  total, enough for some 80 visible tabs. A stream starts from the version of
  a list, so that it never begins with the whole inventory. At most 128 KiB
  that a client has not taken yet are kept for it, and a client that does not
  take an event within 30 seconds is cut off.
- **Connections:** 128 open calls per user and 1,000 connections in total.

Measured by hand in a container with the chart's 512 MiB, with 15 users:

| Load | Most memory |
|---|---|
| The most expensive requests without a pause | 247 MiB |
| 400 streams that nobody reads, 400 changes a second, and lists without a pause | 421 MiB |

Without the limits in total, either load ended the gateway. The performance
test opens 400 unread streams too and fails when the gateway process needs
more than the chart allows.

A single user can hold a third of the places, so a few users acting together
can make the console slow for the others, but not end it.

## In the browser

- A list shows 200 rows and adds 200 on request. Search, filters and sorting
  work on all objects, up to 5,000 per list.
- Changes are shown at most four times a second.
- A tab that has been out of sight for 30 seconds closes its watch streams. It
  continues from the same point when shown again.
