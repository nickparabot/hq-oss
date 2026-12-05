# Security policy

Muchiround builds digital products for African markets. We welcome reports from
security researchers, and from anyone who finds a problem in our software.

## Reporting a vulnerability

Email **security@muchiround.com**.

Please do not open a public issue, pull request or discussion for a security problem.

Include what you can of:

- what is affected (component or feature) and the version: the git commit, the connector
  version from `hermes hq doctor`, or the app build;
- how to reproduce it, step by step, and what an attacker gains;
- whether it needs a paired phone, access to the server, or a position on the network;
- how you want to be credited, if at all.

Do not send real secrets, device keys, pairing codes or other people's data. A redacted log
or a proof of concept against your own test setup is enough.

## Scope

In scope:

- the **HQ connector**: the Hermes plugin, and the self-hosting kit that ships with it
  (`hermes hq setup`, `hermes hq doctor`, the installer and the edge probe);
- the **HQ relay**: push enrolment and delivery;
- the **HQ phone app**;
- the **edge allowlist** that ships with the self-hosting kit, and the site block
  `hermes hq setup` writes: a route the app does not need that gets through, or a
  credential that leaks into a log.

Out of scope: Hermes itself (report that to the Hermes project), your own server, operating
system, reverse proxy, DNS or firewall setup, the developer-only backend that ships in the
source tree other than its allowlist, and findings that need a modified allowlist or an
unsupported Hermes version.

Nothing in this policy gives anyone permission to test systems they do not own or are not
authorised to test.

## What happens next

- We acknowledge your report within **3 business days**.
- We tell you whether we can reproduce it, and keep you updated until it is fixed or closed. We
  also tell you when a fix ships.
- We ask that you give us reasonable time to ship a fix before you disclose it publicly. We'll
  agree a disclosure date with you before any details go public.

We do not run a bug bounty and we do not pay for reports.

## Safe harbour

We will not take legal action against a researcher who acts in good faith under this policy:
who reports through security@muchiround.com, does not exploit a finding beyond what is needed
to demonstrate it, does not access, change or disclose other people's data, and gives us
reasonable time to fix the problem before disclosing it publicly.

This applies only to conduct inside the scope above that follows this policy. It does not
cover extortion, theft of data or of service, damage to other people's systems, or testing
systems the researcher does not own and is not authorised to test.

## About this policy

Muchiround LLC — security policy version 1.1, 10 November 2026. Questions about this policy,
or about a report you have already sent: security@muchiround.com.
