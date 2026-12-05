# App Links host: push taps (`/app/e/`) and Visa sign-in (`/app/auth/`)

Owner: ops (Nick). Slices: A6 (AC-81), D11 A-V1 (AC-86). Security: SR-20.

One https host, the **App Link host**, carries both:

| Path | What | Who sends people there |
|---|---|---|
| `/app/e/<relay id>/<event id>` | push-tap App Link (AC-81) | notifications |
| `/app/auth/callback?code=…&state=…&iss=…` | Muchiround Visa sign-in redirect (AC-86) | Visa, after sign-in |
| `/app/invite?i=<id>` | Visa organization invitation (AC-85, LATER slice A-V3) | Visa invitation email |

The host is chosen once per build with `HQ_APP_LINK_HOST` (app.config.ts). The Visa HQ app's
redirect must name the same host: V0 registered `https://hq.ourco.example/app/auth/callback`
(`shared/hq-visa/provision.py once --link-host hq.ourco.example`, company-repo). To use another
host, re-run that with `--link-host <host> --apply` and build with the same `HQ_APP_LINK_HOST`.

## What the build does

* `HQ_APP_LINK_HOST` unset: no App Link, no Visa sign-in ("This version of HQ can't sign in with
  Muchiround Visa yet."), no https intent filter (guard rail AC-81).
* Set: MainActivity gets ONE verified (`autoVerify`) https filter for that host with exactly the
  path prefixes `/app/e/` and `/app/auth/` (guard rails AC-81 and AC-86;
  `plugins/with-visa-auth-tab.js` adds `/app/auth/`). Nothing else is exported.
* Visa sign-in opens an **Auth Tab** (Chrome 137+): Chrome checks this host's Digital Asset Links
  for the app, then hands the redirect straight back to the app (no intent involved). If the check
  fails, the app shows "HQ couldn't finish signing in: its sign-in link isn't verified on this
  phone yet." (`link_unverified`).
* Browsers without Auth Tab: a **Custom Tab**, and the redirect comes back through the verified
  App Link above. `app/+native-intent.tsx` keeps it out of the router; `modules/hq-auth-tab` reads it.

## The file: `https://<host>/.well-known/assetlinks.json`

Generate it (fingerprint = the **app signing** certificate's SHA-256, per package):

```
node scripts/assetlinks.js \
  --app com.example.hq.preview=<AA:BB:…:FF> \
  --app com.example.hq.dev=<AA:BB:…:FF>
```

The production id is a placeholder until Legal clears the name (L-3); the script refuses it.

Serving rules (Android and Chrome both fail closed on any of these):

* `200`, `Content-Type: application/json`, over https with a valid certificate, **no redirect**.
* Reachable from the public internet (Google's verifier and Chrome fetch it).
* `assetlinks.json` has no paths: it covers the whole host. Paths are claimed only by the app's
  intent filter. So do not put other apps' statements on this host.

What the host serves at `/app/auth/callback` (only reached when the app is NOT installed or the
link is not verified): a static "Open this on your phone with HQ installed" page. **Do not log query
strings on this path.** The code is single use and useless without the PKCE verifier that only the
phone's memory holds, but it still does not belong in a log.

## Check it

```
curl -sSI https://<host>/.well-known/assetlinks.json         # 200, application/json, no Location
curl -sS 'https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://<host>&relation=delegate_permission/common.handle_all_urls'
adb shell pm get-app-links com.example.hq.preview            # <host>: verified
adb shell pm verify-app-links --re-verify com.example.hq.preview
```

Then on the phone: "Sign in with Muchiround Visa" with a throwaway Visa user, and check the app
shows "Signed in to Muchiround Visa as …".

## Status (2026-11-01)

`hq.ourco.example` does not resolve yet, so no build can finish a Visa sign-in until ops stand the
host up with the file above (proposed follow-up on the A-V1 card).
