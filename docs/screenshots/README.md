# Screenshots

Taken on 2026-12-20 by the browser suite (`make browser-test ARGS="--project=chromium tests/pages.spec.ts"`) in Chromium at 1440 px. The data is the suite's seed data (`test/browser/seed`): made-up names and `example.test` addresses, with no lab or customer data. The suite attaches a full-page screenshot of every page and tab, in both themes and at three widths, to its local HTML report; these are a selection.

| Page | Screenshot |
|---|---|
| Sign-in with a local account | [sign-in.png](sign-in.png) |
| Overview | [overview.png](overview.png), [dark](overview-dark.png) |
| Physical hosts | [hosts.png](hosts.png) |
| Host: summary, current run, pools and operations | [host-summary.png](host-summary.png), [dark](host-summary-dark.png) |
| Host: hardware from the inspector report | [host-hardware.png](host-hardware.png) |
| Host: schema-derived form | [host-form.png](host-form.png) |
| Host in Error, with its cause | [host-error.png](host-error.png) |
| Register a host (write-only BMC credentials) | [host-register.png](host-register.png) |
| Host pool members | [pool-members.png](pool-members.png) |
| Beskar7 machine, during provisioning | [machine.png](machine.png) |
| Create a machine template | [template-create.png](template-create.png) |
| Cluster: topology down to hosts | [cluster.png](cluster.png) |
| Guided provisioning of a node | [provision.png](provision.png) |
| YAML workspace | [workspace.png](workspace.png) |
| Diagnostics: problems, components, metrics | [problems](diagnostics-problems.png), [components](diagnostics-components.png), [metrics](diagnostics-metrics.png) |
| Users: local accounts, and who has which profile | [accounts](users-accounts.png), [access](users-access.png) |
| Beskar7 configuration and Helm values | [configuration.png](configuration.png) |

To take them again, run the command above and open `test/browser/playwright-report`. The screenshots are attached to each page test. CI does not take them.
