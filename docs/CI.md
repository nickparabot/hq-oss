# CI (`bin/ci`)

One local runner for every PR (BRIEF "Workflow"). It needs Node 26 and npm, and runs on Linux with no Android SDK, Mac or Apple account. On green it ends with `gh signoff` (Basecamp's [gh-signoff](https://github.com/basecamp/gh-signoff) extension), which posts a green `signoff` commit status on the PR head. A PR is mergeable only with that status on its head commit. An empty GitHub Actions run is not green.

```
bin/ci                     # full run, then gh signoff
CI_SIGNOFF=0 bin/ci        # full run, no signoff
CI_FRESH_INSTALL=1 bin/ci  # force npm ci
```

CI's own Hermes checkout comes from `~/.config/hq/ci.env` when that file exists. `bin/setup` writes it on contributor machines; it sets `HERMES_AGENT_DIR`, `HERMES_AGENT_REPO` and `HERMES_PYTHON` to a pinned v0.22.2 checkout at `~/.cache/hq/` with its own uv venv. Without the file, CI uses `~/.hermes/hermes-agent` (agentbox).

`gh signoff` needs a clean tree, pushed to the PR branch. `bin/ci` refuses to sign a dirty tree.
It also sets the branch upstream itself: `git push origin HEAD` (how agents push a worktree branch)
leaves none, and `gh signoff` then dies with "current branch is not tracking a remote branch" on the
last line of an otherwise green run (PR #52, 2026-11-06). `bin/ci` therefore runs
`git push -u origin HEAD` before signing, so a fully green run never reports failure because of how
the branch was pushed.

The step (`scripts/signoff-upstream.sh`, `--check` reports without pushing, tested in
`scripts/signoff-upstream.test.ts`) resolves `@{push}` — the exact ref gh-signoff's own `is_clean()`
checks — and pushes only when that fails to resolve. `@{push}` is not the same as `@{u}`: under
`push.default=current|matching` it resolves with no upstream configured, gh signoff is already happy,
and the step correctly does nothing. On a detached HEAD, on `push.default=nothing`, or when the push
fails, it stops with the manual fallback: `git push -u origin HEAD && gh signoff`.

## After the merge: the release checklist

Green CI proves the code. It does not prove the running system: `bin/ci` cannot see the dashboard
process or the Caddy edge. Two steps are manual on agentbox / `hq.ourhost.example`, and skipping either
leaves a working feature looking broken. On 2026-11-06 (blocking-questions 1a) both were skipped and
it cost 90 minutes on a feature that was already correct.

### 1. A `connector/` change is not live until the dashboard restarts

The hq connector is a Hermes plugin. `hermes-dashboard.service` imports
`$HERMES_HOME/plugins/hq` **at process start**; both the web UI and the phone app's API go through
that one process. Merging changes the repo. Refreshing the installed copy changes files under
`$HERMES_HOME/plugins/hq` (on agentbox every profile's `plugins/hq` is a symlink to that one copy,
so one refresh covers them all; for a BYO install `connector/install.sh` copies the kit into
`<HERMES_HOME>/plugins/hq`). Neither changes the running process.

That is why the two disagree: a worker session imports the plugin when the session starts, so every
worker profile had the new code within minutes of the merge, while the dashboard — up since
**2026-11-03** — never re-imported and had no `/questions` route at all.

Check, on every merge that touches `connector/` (or `plugins/hq`):

```
# when did the running process start?
systemctl --user show hermes-dashboard.service -p MainPID -p ExecMainStartTimestamp
ps -o lstart= -p "$(systemctl --user show hermes-dashboard.service -p MainPID --value)"

# when did the merge land?
git -C ~/work/hq log -1 --format='%cI %h %s' origin/main
```

If `ExecMainStartTimestamp` predates the merge commit, the running process does not have the code:

```
systemctl --user restart hermes-dashboard.service
systemctl --user is-active hermes-dashboard.service          # active
journalctl --user -u hermes-dashboard -n 50 --no-pager | grep -iE 'hq|error|traceback'
```

The unit is a **user** unit (`/home/user/.config/systemd/user/hermes-dashboard.service`); there is no
system unit, so `sudo systemctl restart hermes-dashboard` fails with "Unit not found". The install
runbook's older `sudo systemctl ...` lines predate the move to `--user`.

`KillMode=mixed` means the whole cgroup goes down with the process: any Metro bundler or tunnel started
as a child of that unit dies with it. Restart them afterwards, and re-check the phone connects.

A restart is not cosmetic: it is what loads new `plugins/hq` code for the phone app, not only the web
UI. A connector route that exists in the repo and in `~/.hermes/plugins/hq` is still a 404 to the app
until the process that serves the app has been restarted on that code.

### 2. The mobile edge is default-deny; a new route needs an allowlist entry

`hq.ourhost.example` proxies **only** what `/etc/caddy/sites.d/00-hq-allowlist.caddy` names, as path +
method + device-JWS header shape. Everything else gets a bare **404 before the connector is reached**.
The connector can serve a route perfectly and the app still sees a 404.

So: **any new `/api/plugins/hq/*` route ships with its allowlist entry in the same change set**, and
that file is a security change — a PR with Anton's review (SA-9), never a hand edit on the box.

- Add the path to the existing `path_regexp` alternation in the matcher for the right **method** and
  credential shape (`@rest_get` → `rget`, `@rest_post` → `rpost`, and the body-size limit that block
  sets). Do not add a new looser matcher.
- **Mirror the connector's own validator**, never a looser pattern. Ids are pinned in code —
  `connector/hq/hq_connector/questions.py`: `QUESTION_ID_RE = re.compile(r"^q_[A-Za-z0-9_-]{20}$")` —
  so the edge carries `^q_[A-Za-z0-9_-]{20}$`, not `[^/]+` or `.+`.
- Bump the header (version, date, who, spec/card, reviewed PR sha), keep a backup beside the file, and
  reload through the admin API:
  `caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`.
- Order: connector restart (step 1) **and** allowlist reload both done before anyone tests from the
  phone. Either one alone still fails, and the failure looks identical.
- The reviewed artifact is the copy in **this repo**, `dev-backend/00-hq-allowlist.caddy`; the box file
  is deployed from it. Keep them in step in both directions. On 2026-11-06 the box ran v1.6 (the
  questions routes) while the committed copy was still v1.5 — the routes that unblocked 1a existed only
  on the box and no branch carried them; PR #63 closed that gap and the two are byte-identical again
  (sha256 `d57ba68f…5752c6`). A box-only edit means the next reviewer approves a file that does not
  describe what is running, and the next deploy of the committed copy silently re-breaks the route.
  Diff the two (`cmp dev-backend/00-hq-allowlist.caddy /etc/caddy/sites.d/00-hq-allowlist.caddy`)
  before approving any allowlist change.

### Verify by asking the app, not with `curl`

Authentication is a blanket gate: **every** path answers 401 without a device token, and default-deny
answers 404. A 404 from Caddy and a 404 from an unknown upstream route are the same bytes. So a `curl`
of a new route tells you nothing about whether the route exists.

The discriminating evidence is the app's own request in the edge log. `jq` is not installed on
agentbox; the log is one JSON object per line, so python3 reads it:

```
sudo tail -F /var/log/caddy/hq-access.log | python3 -u -c 'import json,sys
for line in sys.stdin:
    r = json.loads(line)
    if "/api/plugins/hq/" in r.get("request", {}).get("uri", ""):
        print(r["ts"], r["request"]["method"], r["request"]["uri"], r["status"])'
```

Records are Caddy 2.11.2's JSON log encoding: `ts`, `request.method`, `request.uri`, `status`. The
site imports `hq_log` above the routes (`dev-backend/hq-dev.caddy`), so a request the allowlist
refuses is logged too — a 404 line here is the edge answering, not the connector. The file is
`0600 caddy:caddy`, `roll_size 20MiB` / `roll_keep 10`, rotated as `hq-access-*.log.gz` beside it
(read it as root, or from the `caddy` group). `hq_log` strips `Authorization`/`Cookie` and redacts the
WS `ticket`, so the lines are safe to quote on a card.

- `status: 404` for the app's request → the edge refused it: the allowlist is missing the path (or has
  the wrong method/header shape). Cross-check `$HERMES_HOME/hq/audit.log` — no entry means the
  connector never saw the request.
- anything else (200, or a 403/429 from the connector) → the edge proxied it and the connector
  answered. A non-200 here is an app/connector problem, not an edge problem.

`hermes hq doctor --edge https://hq.ourhost.example` runs 36 read-only edge rows and records the result;
use it when you want the whole surface checked, not one route.

## One bin/ci per host (CI-LOCK)

Two `bin/ci` runs at once (jest + connector e2e + prebuild) get OOM-killed on agentbox (15.6 GB). So
before any step `bin/ci` takes an exclusive `flock` on `HQ_CI_LOCK`, default `~/.cache/hq-ci.lock`
in the user's passwd home: it does not depend on the checkout, the worktree or a rewritten `HOME`,
so workers, `hq-gate.sh` and the watcher all meet the same lock.

| Variable | Default | Meaning |
|---|---|---|
| `HQ_CI_LOCK` | `~/.cache/hq-ci.lock` | lock file (never deleted; it holds the holder's pid, checkout and start time) |
| `HQ_CI_LOCK_TIMEOUT` | `2700` (45 min) | seconds to wait, then fail with a clear message |
| `HQ_CI_LOCK_POLL` | `60` | seconds between "waiting for another bin/ci (pid ...)" lines |

The lock lives on an fd, so it is released on any exit, including SIGKILL. On INT/TERM/HUP `bin/ci`
also kills the running step's process tree first, so no orphaned jest or pytest keeps eating memory
after the lock is free. Steps run with the lock fd closed, so nothing a step leaves behind can hold
the lock. `bin/ci --lock-only` (with `HQ_CI_LOCK_HOLD=<s>`) takes the lock and runs no step; it is
the hook `scripts/ci-lock.test.ts` uses. Do not wrap `bin/ci` in your own `flock` on the same file:
the inner lock would wait for the outer one forever (until the timeout).

## Steps

| Step | What it enforces |
|---|---|
| Setup | `npm ci` when `package-lock.json` changed since the last install |
| Security: secret scan | `gitleaks dir .` (config `.gitleaks.toml`) when gitleaks is on PATH; always fails on tracked `.env*`, keystores, `.p8/.p12/.pem/.key`, Firebase config files |
| Vendor | `src/hermes/shared` is byte-identical to `git archive` of the pinned hermes-agent SHA (skipped with a notice if that repo is absent) |
| Types | `tsc --noEmit` (strict) |
| Lint | ESLint, zero warnings. G4: `Platform` imported only in `src/platform/`. G9: `SafeAreaView` from `react-native-safe-area-context`. SR-22: no `console` outside `src/log/`. Hermes code only via `src/hermes` |
| Tests | Jest (`jest-expo`) |
| Contract: app gateway manifest (AC-63) | `connector/bin/contract`: `connector/hq/hq_connector/app_contract.json` covers every gateway method, server request and notification the app sources name, with hashes matching the vendored `gateway-contract.openrpc.json`. Stdlib python3 only, so it fails fast before pytest. The cross-tag and live-Hermes checks run in the pytest step (`test_contract_openrpc.py`) |
| Connector: pytest | `connector/bin/test`: hq-connector unit, contract (Hermes v0.23.4 seams) and real-dashboard e2e tests, run on the installed `hermes` launcher's interpreter against a throwaway `HERMES_HOME` (never `~/.hermes`). Needs a Hermes install on the box (see `connector/README.md`) |
| Relay: pytest | `relay/bin/test`: hq-relay unit and HTTP tests against a fake Google OAuth + FCM HTTP v1 endpoint on loopback (no network, no real credentials), the CLI, and static checks on the container packaging (`relay/tests/test_container.py`: the Dockerfile runs as a numeric non-root uid, no build args, `COPY` only of the code and the hash-pinned requirements, digest-pinned slim base, HEALTHCHECK on `/v1/health`; the compose file keeps R-RELAY-1's containment: no shared network or published port, read-only root, `cap_drop: ALL`, the key as a read-only bind, memory/CPU/pids limits, no secret env values). Private venv `relay/.venv` with pinned pytest + cryptography + PyYAML. pip and pytest run under `env -u PYTHONPATH`: an inherited `PYTHONPATH` (a Hermes worker sets one) made pip skip `cffi` in a fresh venv, and the relay tests then failed to import `cryptography`. The image build itself is `relay/bin/container-smoke` (needs Docker; run by hand, not in bin/ci) |
| Broker: pytest | `broker/bin/test`: hq-connect broker (HQ Connect E1+). Store, ops CLI (`hqc` as a subprocess), secret-file rules, the Composio session builder against `tests/fakes.py:FakeComposio` (instant off, direct-tools preset, pinned versions, no `require_approval`, opaque `user_id`, read-back check of the config **and** of the session's own tool list: allow-list, pinned version, reviewed schema hash), the tool catalogue (`tests/test_catalog.py`: every slug in the pinned live listing classified, only the reviewed M1 read set exposed, each load-time rule proven on a mutated copy), the `/mcp` surface (`tests/test_mcp.py`: tool list = allow-list (AC-8), unlisted = "not available to this agent", untrusted wrapping that provider text can't break out of (SR-C18), metadata-only Activity (AC-10), held writes as normal results (AC-46), session drift destroys the session), real HTTP on loopback, and the **tenancy suite** (`tests/test_tenancy.py`, SR-C25 / AC-6: every bearer route called with tenant A's bearer and tenant B's ids answers the same 404 as an unknown id; a route in `hq_broker.app.ROUTES` without a tenancy case fails). Static checks on the packaging (`tests/test_container.py`, R-BROKER-1). No network, no real credentials. Private venv `broker/.venv` from the hash-pinned `requirements.txt` plus pytest/PyYAML, under `env -u PYTHONPATH`. The image itself is `broker/bin/container-smoke` (needs Docker; by hand) |
| Broker: Hermes interop | `broker/bin/hermes-interop` (HQ Connect E2, AC-8): starts a broker (fake Composio) on loopback and runs the **pinned Hermes v0.22.5 image** (`broker/tests/interop/HERMES_IMAGE`, the tenant template's digest) on the host network with the spike §1.3 config (`trust: full`, bearer from the profile `.env`, `tools.include`). Hermes's own `discover_mcp_tools()` must register exactly Front Desk's allow-list (Books: none), a read through `registry.dispatch` comes back wrapped as untrusted, an unlisted tool called straight at the broker with Hermes's `mcp` client is "not available to this agent", and three held writes in a row leave Hermes's per-server breaker at 0 (AC-46). Needs Docker; the image is pulled by digest on first run. No network beyond the pull, no real credentials |
| Tenant template: pytest | `deploy/tenant/bin/test`: static guards on the managed-tenant template (`tests/test_template.py`: no ports, privileged, host namespaces, devices, bind mounts or Docker socket in `compose.yaml`; hermes keeps exactly the five bootstrap capabilities and the 1g/1g/0.5/512 limits; no secret values or `*_ALLOW_ALL_USERS` in `environment:`; the Hermes base pinned by version and digest inside the connector range; the edge allowlist byte-identical to addendum-1 v1.5 by sha256; no answer key in the team bundle) and unit tests of the boot hook, team seeding, the routine trigger and the operator scripts, with every network call faked (the OpenRouter key never reaches stdout or the registry). Private venv `deploy/tenant/.venv` (pytest + PyYAML). Runtime checks are `deploy/tenant/bin/tenant-check`, not CI |
| Guard rails: static | see below |
| G2 bundles | `expo export --platform android --platform ios --source-maps` |
| Licences | lockfile scan + notices drift (see `docs/LICENCES.md`) |
| G2 android-prebuild | `expo prebuild --platform android --no-install` for each variant in `tmp/prebuild/`, then manifest checks |
| G2 ios-prebuild | `expo prebuild --platform ios --no-install` for each variant, then Info.plist / project checks |
| Tree | nothing left modified by CI |

## Guard rails (feasibility §12.3)

| Rail | Check in CI | Where |
|---|---|---|
| G1 CNG | fails if `android/` or `ios/` is tracked | `guardrails.mjs static` |
| G2 iOS bundle + prebuild | iOS bundle and prebuild on every run | `bin/ci` |
| G3 deps support iOS | every native module autolinked on Android also autolinks on iOS (`expo-modules-autolinking`); exceptions need a written entry in `scripts/guardrails/g3-exceptions.json` | `static` |
| G4 platform code behind adapters | ESLint for `Platform`; `*.android.*` / `*.ios.*` files only under `src/platform/`, every Android file has an iOS sibling | ESLint + `static` |
| G5 P-256 only | no RSA / Ed25519 / secp256k1 / ES384 / RS256 in `app/`, `src/`, `modules/` (one exception: `src/visa/*.ts` and `src/testing/visa.ts` may name `ES384`, Visa's token alg that the phone only checks in a header; D11 A-V1) | `static` (the A2 module API review is still required) |
| G6 iOS background rules | `FOREGROUND_SERVICE` blocked with `tools:node="remove"` (also strips it from library manifests at merge), no `<service>` in the app manifest, no `UIBackgroundModes`. AC-80 as amended by R-BG-1: no background socket beyond a short grace (Settings, default 2 minutes), kept by a plain JS timer only, so these rails are unchanged | prebuild |
| G7 push abstraction | relay: one `PushProvider` interface, the FCM sender tested against a fake FCM, the APNs stub refused at registration, and a fake APNs provider receiving the same `{v, b, e, p}` (`relay/tests`); app side from A6 | relay pytest + review |
| G8 no Android-only security deps | no Play Integrity / SafetyNet package | `static` |
| G9 navigation and layout | Expo Router; safe-area lint | ESLint + review |
| G10 storage | first-launch Keychain clearing is built and unit-tested (`src/storage`) | Jest |
| G11 deep links | `hq-pair` is never a manifest/plist scheme; the dev-launcher scheme only in the dev build; preview/production have no scheme and no BROWSABLE intent filter at all, and `app/+native-intent.tsx` exists (SR-20, Security N-4) | static + prebuild |
| D-6 share target (A5) | exported components in the app manifest are exactly `.MainActivity` and `expo.modules.hqshare.ShareTargetActivity`; the share target has exactly one intent filter (`ACTION_SEND` + `DEFAULT`, MIME types only from `text/*`, `image/*`, `application/*`, no scheme/host/path), is `noHistory` + `excludeFromRecents` with no custom `launchMode`; no `SEND_MULTIPLE`, `SENDTO` or `PROCESS_TEXT` anywhere (PRD AC-37) | prebuild android |
| AC-78 permissions (A5) | Android: requested permissions (not `tools:node="remove"`) are an allowlist in `scripts/guardrails.mjs` (`INTERNET`, `CAMERA`, `RECORD_AUDIO`, `MODIFY_AUDIO_SETTINGS`, `VIBRATE`, biometric, notifications, network state). iOS: camera, microphone and photo-library purpose strings present; only those plus Face ID and the dev launcher's local-network string. Replaces A2's "scanner is camera only, no RECORD_AUDIO" rail: dictation needs the mic, asked at point of use; the scanner still never records (`recordAudioAndroid: false` on expo-camera) | prebuild android + ios |
| AC-34 voice-config | no string literal naming the backend's `voice-config` route in `app/` or `src/` (it would hand a provider key to the phone) | static |
| G12 Android-only extras additive | nothing to check yet | review |

Also checked: SR-21 (Security N-3, amended by BRIEF R-SCR-1), `MainActivity.kt` sets `FLAG_SECURE` and hides overlays before `super.onCreate`, and only the screen-security adapter clears the flag, only when the "Allow screenshots" setting is ON and no sensitive surface is open. Static rule (`scripts/guardrails/sr21.js`, tested by `sr21.test.ts` on fixtures and on the real tree): exactly one native clear, in `HqDeviceKeyModule.kt` `setScreenSecure`; `setScreenSecure` is called only from `src/platform/screen-security.ts`, from one call site; any other `clearFlags(…FLAG_SECURE)`, `setFlags(0, …FLAG_SECURE)`, masking the flag out, `setHideOverlayWindows(false)` or `setSecureWindow` fails. The "only when ON and no sensitive surface" part is the adapter's logic, pinned by `src/platform/screen-security.test.ts`, `src/settings/screenshots.test.ts` and `src/ui/secure-surface.test.tsx`. ESLint also bans React Native's `KeyboardAvoidingView` (A3.1: edge-to-edge needs `react-native-keyboard-controller`). App ids per variant (D-3), "Hermes" never in the app name, `runtimeVersion` a static string while OTA is off (and `{ policy: 'fingerprint' }` again the moment `updates.codeSigningCertificate` is set), OTA off unless `updates.codeSigningCertificate` is set and no `eas update` publishing step anywhere (BRIEF rule 7), `allowBackup="false"` (SR-19), no cleartext in the release manifest and ATS arbitrary loads off (SR-17), every Android component sets `android:exported` explicitly.

The prebuild checks read the generated `AndroidManifest.xml`, not the Gradle-merged one (that needs the SDK). Library manifests are merged on EAS, which is why `FOREGROUND_SERVICE` is removed with a merge marker. Anton's pre-dogfood review (F-9) audits the merged manifest from the first APK.

## Optional: local Kotlin compile check

`bin/ci` has no Android SDK, so it does not compile Kotlin in `modules/*/android`. Before spending
an EAS build on a native change, compile it locally in the `hq-android-build:local` image (JDK 17 +
Android SDK, about 2 GB, kept on agentbox):

```
node scripts/guardrails.mjs prebuild android        # generates tmp/prebuild/android-<variant>/
cp -r tmp/prebuild/android-preview/. "$TMPDIR/hq-kt"  # scratch copy, never commit android/
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp/h -e GRADLE_USER_HOME=/tmp/h/.gradle \
  -v "$PWD:$PWD" -v "$TMPDIR/hq-kt:$TMPDIR/hq-kt" -w "$TMPDIR/hq-kt/android" hq-android-build:local \
  sh -c 'mkdir -p /tmp/h && ./gradlew --no-daemon :hq-device-key:testDebugUnitTest :hq-share:testDebugUnitTest :hq-device-key:compileReleaseKotlin :hq-share:compileReleaseKotlin :hq-media:compileReleaseKotlin :app:compileReleaseKotlin'
```

`testDebugUnitTest` (AGP 9 runs unit tests for debug only) runs the module's JVM tests (`KeySecurityLevelTest`, the N-1 key-level
allow-list) and `ShareSourceTest` (A5 B-1: own providers refused behind a `<userId>@` prefix and by
uid; N-2: share-image decode bounds). Mount the repo read-write at its own path: the staged copy's `node_modules` is a
symlink into it, and Gradle's included builds write there. The prebuild copies `modules/` into the staged tree, so re-copy it
(`rm -rf "$TMPDIR/hq-kt/modules" && cp -r modules "$TMPDIR/hq-kt/"`) after editing Kotlin.

Kotlin nests block comments: a `text/*` inside a KDoc opens a comment that never closes. Only
this compile check (or EAS) catches it.

Never run it while another `bin/ci` is running on the box (memory and the shared npm cache). It is
a convenience, not a gate: the EAS build is still the proof.
