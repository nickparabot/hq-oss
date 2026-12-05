# Play store listing copy (internal testing)

Author: Alex (Marketing), cards t_c1a8adaf and t_afce5fc8. Verified by string count, not by eye.
Paste these exactly; do not rewrap or "tidy" them.

| String | Chars | Play cap | "Hermes" | non-ASCII |
|---|---|---|---|---|
| Title A (recommended) | 30 | 30 (at cap) | 0 | none |
| Title B | 29 | 30 | 0 | none |
| Short description | 69 | 80 | 0 | none |
| Full description | 1938 | 4000 | 2, both inside the non-affiliation sentence | none |
| What's new (internal testing) | 376 | 500 | 0 | none |

The non-affiliation sentence is byte-identical to Legal's text (`legal/deliverables/2026-10-hq-mobile-legal.md`
§2.3) with `[App name]` → `HQ` in all three slots. No price, no buy button, no subscription wording, no link to
kudapara.com, no HTML, no emoji.

**L-3 name swap:** the name is the `HQ: ` prefix of either title plus five occurrences of "HQ" in the full
description (two inside the non-affiliation sentence). The short description and release notes carry no name and
survive a swap untouched. The developer name is Kudapara (Pty) Ltd.

## Title A (recommended) — 30 / 30

```
HQ: your agent's control panel
```

## Title B — 29 / 30

```
HQ: approve your agent's work
```

## Short description — 69 / 80

```
Approve, answer and follow your self-hosted AI agent from your phone.
```

## Full description — 1938 / 4000

```
Your agent does real work on real systems. HQ is how you stay in control when you are away from the desk.

Approve or deny an action before it happens. Answer the question your agent is stuck on and let it carry on. Read the brief it prepared overnight. Follow the project you care about. A few taps, from your phone.

HQ is a phone client for your own agent backend, the one running on your own server. The agent keeps running there. HQ is the control surface you carry: the work stays on your machine, the decisions come to you.

What you can do:
- Approve or deny what your agent wants to do, before it does it
- Answer a question your agent is blocked on, and pick the work back up
- Read the daily brief without opening a laptop
- Follow a project and see what actually moved
- Get notified when your agent needs a decision, not when it has finished talking

How it connects:
- Bring your own backend. Pair it once with a QR code and a device key.
- Already a Muchiround customer? Sign in with Muchiround Visa.
- Nothing runs on your phone that did not ship with the app. Your agent executes on your server.
- Remove a phone and its access ends: revocation is per device.

Your data, plainly:
- With your own backend, the messages, files and audio you send go to the server you chose. Whoever runs that server decides what happens to them. We do not see them.
- We hold a push token and device identifiers so notifications can reach you.
- You can remove a backend or delete your data from inside the app, or ask us to delete it. Deletion removes the device credential and the relay registration; we keep invoices where tax law requires it.

Free to install. No ads.

Android first.

HQ is an independent app made by Kudapara (Pty) Ltd. It works with Hermes Agent, an open-source project by Nous Research. HQ is not made, endorsed or supported by Nous Research. Hermes Agent and other names are trademarks of their respective owners.
```

## What's new — internal testing — 376 / 500

```
First internal test build.

- Sign in with Muchiround Visa, or pair your own backend with a QR code and a device key
- Approve or deny an agent action from the phone
- Answer a question your agent is blocked on
- Daily brief and Kanban cards
- Remove a backend: revokes the device credential and deletes local data

Internal build. Expect rough edges, and tell us what breaks.
```

## Open before this copy goes on a public listing

Marketing flagged six strings for Legal to re-clear; the two that matter:

1. "Nothing runs on your phone that did not ship with the app." EAS Update ships interpreted JavaScript after
   install. OTA is off today (`updates.enabled: false`, guarded by CI), so the sentence is true now — it becomes
   false the day OTA is switched on. Reword or drop it at that point.
2. "We do not see them." True for a bring-your-own backend, but Play's Data safety form counts messages as
   *collected* because they leave the device. If Harvey reads the two as contradicting, cut the clause.

Two dependencies the copy assumes are live: the account-deletion URL (`https://kudapara.com/hq/account-deletion`)
and the in-app deletion path (Linus, card t_cfe2a168). The listing names no support email on purpose —
`support@ourhost.example` does not exist; use the Play developer contact for abuse reports.
