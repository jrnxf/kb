# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                                     |
| -------------------------- | -------------------- | ----------------------------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue                     |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information                    |
| `ready-for-agent`          | `ready-for-ticket`   | Fully specified, ready for the ticket agent of the loop     |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation                               |
| `wontfix`                  | `wontfix`            | Will not be actioned                                        |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Each agent has one label, `ready-for-<agent>`. The label says which agent does the work. The shape of the issue says how: on a spec (an issue with sub-issues), its sub-issues become a ticket list. On a ticket (a sub-issue of a labeled spec), it runs through the approved list, after its blockers.
