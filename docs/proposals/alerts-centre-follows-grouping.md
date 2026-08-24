# Proposal: followed traders and friends in the Alerts Center

**Status: awaiting owner ruling.** Per the 2026-08-24 ruling, this grouping
ships no code until the shape is approved; the ruling then gets logged in
`docs/AURORA.md` at its site of effect. Everything below respects the standing
rejection of a tabbed rebuild (`docs/nest-alerts-architecture.md` §8).

## What the owner asked for

> "The /alerts tab should also show /favorited addresses and added friends,
> where you could mute those alerts or set different ones if you wanted."

## The shape: one new SHELF above Active, not tabs

`/notifications` keeps its single-scroll structure — Active rules, then Fired
history — and gains one shelf at the top: **People**. No tabs, no routes, no
reorganisation of the existing lists.

```
┌ People ──────────────────────────────────────────────┐
│ ◉ XxDragonSlayer69420xX  0x549c90…4892f3             │
│   Following · every trade fires        [Mute] [More] │
│ ◉ 0x8876…0904                                        │
│   Muted · fires nothing, missed trades not replayed  │
│                                        [Unmute] [×]  │
│ ◎ FriendName  0xabc1…22               (friend)       │
│   No alerts for this friend            [Follow]      │
└──────────────────────────────────────────────────────┘
  ACTIVE 4/30 …            (existing, unchanged)
  FIRED …                  (existing, unchanged)
```

**Row sources, merged by lowercased address:**
- Followed traders — wallets with a repeating `WALLET_TRADE` rule
  (`lib/follows/useFollowedWallets`, the follow-state source of truth).
- Friends — `GET /api/friends` (session-gated, mutual). A friend row without
  any rule renders honestly as **"No alerts for this friend"** with a Follow
  action — friends and alerts are unrelated datasets, and a merged list must
  not imply a subscription that does not exist.
- One person, both things → one row, labelled both ("friend · following").

**Per-row actions:**
- **Mute** = `PATCH {enabled:false}` on the wallet's repeating rule. Copy on
  the muted state says what mute means: *"fires nothing; missed trades are not
  replayed"* — the evaluator is forward-only, so mute is a hole, not a pause.
- **Unmute** = `PATCH {enabled:true}` (never a second POST — no unique
  constraint server-side; a duplicate double-fires forever).
- **Unfollow** (under "More", two-stage arm) = DELETE, which also cascades the
  rule's fire history — the arm copy says so.
- **"Set different ones"** = a "+ alert" action per row that opens the
  existing `CreateAlertDialog` with `initialKind="wallet-trade"` and the
  wallet pre-filled — the owner's "set different ones if you wanted" lands on
  the already-reviewed dialog rather than a new editor.

**What the shelf does NOT do:**
- It does not move any existing rule out of Active — a wallet-trade rule
  appears in both places, acting on either updates both (same singleton).
- It does not render for a logged-out visitor, and with a connected wallet but
  no session it shows the same "Authorize to load" affordance the Favorites
  shelf uses — unknown is never rendered as "nobody".
- It does not count or promise anything about friends' *activity* — only the
  alert rules this wallet actually holds.

## Why a shelf and not tabs

The owner already rejected tabs for this page, and the two existing sections
are chronological streams that work. "People" is not a stream — it is a small
roster (30-rule cap bounds it) that answers "who am I watching and is it
live?", which is exactly what sits naturally above the machinery.

## Cost

One new component (`components/alerts/PeopleShelf.tsx`), one friends fetch it
already has an API for, zero schema changes, zero backend changes. The
follows singleton and its tests already exist and are what the leaderboard
and Favorites use — three surfaces, one truth.
