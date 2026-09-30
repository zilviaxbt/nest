# HostDudes support ticket — unexplained host-initiated reboots + node VM memory

Status: READY TO SEND (2026-09-30). Copy the block below into the ticket.
Fill in the two bracketed placeholders from the HostDudes panel before
sending; do not paste any credentials or `.env` contents.

Context for us (not part of the ticket): the box journal records seven
host-side power events with nothing on-box scheduling them (memory:
box-hypervisor-reboots) — six are clean `System is powering down
(hypervisor initiated shutdown)` sequences logged by systemd-logind, and the
09-03 one is a hard stop with no shutdown line at all (journal ends
06:06:46Z, resumes 06:14:53Z, Postgres crash-recovered — which is also what
wiped every cumulative `pg_stat` counter, see dead-indexes-2026-09-30.md §1).
Each one kills long-running jobs unless they were launched with `setsid`,
and the 09-20 reboot (#7 below; the incident notes written before the 08-21
line was found call it #6) orphaned a pg-pool waiter that parked the DEX
live loop for two hours (incident-2026-09-20-ingestion-freeze). Separately
the nitro node VM has now frozen twice (09-15, 09-25) and sits at 25.6 GB
RSS on a 32 GB VM during the execution halt. Times below were read from
`sudo journalctl --list-boots` and
`sudo journalctl -g "hypervisor initiated shutdown" _COMM=systemd-logind`
on 2026-09-30 (21:54Z, re-read 22:45Z). The first draft listed six events;
the re-read surfaced the 2026-08-21 line, and the boot list (readable
without sudo) shows the same seven boot boundaries, all accounted for below.
The journal begins 2026-08-14, so nothing older is visible.

---

**Subject:** R940 [SERVER ID] — seven unscheduled hypervisor-initiated reboots since 2026-08-21, and a memory question on the node VM

Hello,

We have two questions about our server [SERVER ID / hostname as shown in your panel].

**1. Unscheduled reboots**

Our journal shows seven power events that nobody scheduled from inside the
guest — no cron entry, timer or user session requested them. Six are
logged by systemd-logind as `System is powering down (hypervisor initiated
shutdown)` followed by a normal shutdown sequence; the remaining one
(2026-09-03) has no shutdown at all — the journal simply stops and resumes
eight minutes later, and our database came back in crash recovery. Times
(UTC):

| # | Powered down | Back up | Note |
|---|---|---|---|
| 1 | 2026-08-21 23:32:43 | 23:33:40 | hypervisor initiated shutdown |
| 2 | 2026-08-23 16:00:13 | 16:01:28 | hypervisor initiated shutdown |
| 3 | 2026-08-23 22:00:13 | 22:01:19 | hypervisor initiated shutdown, exactly six hours after #2 |
| 4 | 2026-09-03 06:06:46 (last journal entry) | 06:14:53 | **hard stop**, no shutdown logged; PostgreSQL "database system was not properly shut down; automatic recovery in progress" |
| 5 | 2026-09-19 05:31:41 | 05:39:55 | hypervisor initiated shutdown |
| 6 | 2026-09-19 06:32:19 | 06:40:00 | hypervisor initiated shutdown, one hour after #5 |
| 7 | 2026-09-20 23:17:19 | 23:26:23 | hypervisor initiated shutdown |

Could you tell us what initiated each of these on the host side (host
maintenance, hypervisor update, migration, power event, watchdog, or an
automation on your side)? If any of these are planned maintenance we would
appreciate advance notice going forward, and if they are host faults we
would like to know what was changed to prevent the next one. We run a
database and a chain indexer on this machine, so every unplanned power-off
costs us a multi-hour catch-up.

**2. Node VM memory**

The second VM on the same host (the chain node, 8 vCPU / 32 GB) has had its
execution client stall twice recently (2026-09-15 and 2026-09-25). During the
current stall the client process sits at about 25.6 GB resident on the 32 GB
VM. Two questions:

- Does the host apply any memory ballooning, overcommit or swap to that VM
  that could reclaim guest memory under pressure? If so, can it be pinned or
  the balloon disabled for this VM?
- Is it possible to raise that VM to 48 or 64 GB, and what would that cost?

Also, the earlier request to confirm the status of the nightly PBS snapshot
of the main server and to schedule a test restore is still open; an update
on that would be welcome in the same ticket.

Thank you,
[NAME]

---

After sending: log the ticket number and any host-side explanation in
`docs/HANDOFF.md` and the box-hypervisor-reboots memory note. If they confirm
a maintenance schedule, add its window to the backup deadline reasoning in
`scripts/ops/README.md`.
