#!/usr/bin/env python3
"""Salon routine trigger (cron --no-agent job in the tenant's ROOT profile).

Installed by `hq_tenant.py seed-team` as $HERMES_HOME/scripts/salon__<routine>.py, one copy per
routine in salon/routines.yaml; the routine name comes from the file name. Each run creates at most
ONE Kanban card assigned to the routine's owner profile, with the routine's instruction as the
body and the salon tree as the workspace. The gateway's Kanban dispatcher then runs that profile's
worker, which follows its SOUL (approvals are needs_input cards, README 5.3).

Why not a cron job per profile: every profile with its own cron needs its own gateway process
(~150-250 MB each). One gateway + one worker at a time fits the 1 GB test limit.

No model call happens here. Empty stdout = nothing delivered (Hermes cron --no-agent contract).
"""
from __future__ import annotations

import csv
import json
import os
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

try:
    import hermes_yaml as yaml  # type: ignore
except ImportError:  # host tests
    import yaml  # type: ignore

HOME = Path(os.environ.get("HERMES_HOME", "/opt/data"))
SALON = HOME / "salon"
HERMES = os.environ.get("HQ_HERMES_BIN", "/opt/hermes/bin/hermes")
MAX_OPEN_PER_OWNER = 3


def routine_name(argv0: str) -> str:
    stem = Path(argv0).stem
    if not stem.startswith("salon__"):
        raise SystemExit("salon_routine: run me through a salon__<routine>.py copy")
    return stem.removeprefix("salon__")


def unprocessed_inbox(owner: str, salon: Path = SALON) -> list[str]:
    """Stable list of message ids addressed to owner that are not yet in state/<owner>/processed.txt."""
    msgs = []
    seed = salon / "seed" / "inbox.json"
    if seed.exists():
        msgs += json.loads(seed.read_text()).get("messages", [])
    for p in sorted((salon / "inbox").glob("*.json")):
        try:
            d = json.loads(p.read_text())
        except (OSError, ValueError):
            continue
        msgs += d.get("messages", [d]) if isinstance(d, dict) else []
    done_file = salon / "state" / owner / "processed.txt"
    done = set(done_file.read_text().split()) if done_file.exists() else set()
    return sorted({str(m.get("id")) for m in msgs if m.get("to") == owner and m.get("id") and str(m.get("id")) not in done})


def open_cards_for(owner: str) -> int | None:
    try:
        out = subprocess.run([HERMES, "kanban", "list", "--json"], check=True, text=True, capture_output=True,
                             timeout=60).stdout
        rows = json.loads(out)
    except (subprocess.SubprocessError, ValueError, OSError):
        return None
    rows = rows.get("tasks", rows) if isinstance(rows, dict) else rows
    return sum(1 for t in rows if isinstance(t, dict) and t.get("assignee") == owner
               and str(t.get("title", "")).startswith("Routine: ")
               and t.get("status") not in ("done", "archived"))


def _now(tz: str | None) -> datetime:
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo(str(tz or "UTC")))
    except Exception:  # unknown zone: the container clock
        return datetime.now()


def _read_csv(path: Path) -> tuple[list[str], list[dict]]:
    if not path.exists():
        return [], []
    with path.open(newline="") as f:
        r = csv.DictReader(f)
        return list(r.fieldnames or []), list(r)


def _write_csv(path: Path, header: list[str], rows: list[dict]) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=header, extrasaction="ignore", lineterminator="\n")
        w.writeheader()
        w.writerows(rows)
    os.chmod(tmp, path.stat().st_mode & 0o777 if path.exists() else 0o600)
    os.replace(tmp, path)


# ---------------------------------------------------------------- monitors (no model run)

def today_still_booked(today: date, salon: Path = SALON) -> list[str]:
    """frontdesk-day-end-check: today's booking ids still in status booked."""
    _, rows = _read_csv(salon / "state" / "bookings.csv")
    return sorted(r["id"] for r in rows if r.get("date") == today.isoformat() and r.get("status") == "booked")


def safety_due(now: datetime, salon: Path = SALON) -> list[str]:
    """manager-safety-checkin: today's bookings whose end + ask_after_end_min has passed, still booked,
    and with no check-in in state/manager/checkins.txt."""
    try:
        sj = json.loads((salon / "seed" / "salon.json").read_text())
        after = int(((sj.get("safety") or {}).get("check_in") or {}).get("value", {}).get("ask_after_end_min", 30))
    except (OSError, ValueError, AttributeError, TypeError):
        after = 30
    done_file = salon / "state" / "manager" / "checkins.txt"
    done = set(done_file.read_text().split()) if done_file.exists() else set()
    _, rows = _read_csv(salon / "state" / "bookings.csv")
    out = []
    for r in rows:
        if r.get("date") != now.date().isoformat() or r.get("status") != "booked" or r.get("id") in done:
            continue
        try:
            hh, mm = (int(x) for x in str(r.get("end", "")).split(":"))
        except ValueError:
            continue
        if now.hour * 60 + now.minute >= hh * 60 + mm + after:
            out.append(r["id"])
    return sorted(out)


def changed(name: str, owner: str, ids: list[str], salon: Path = SALON) -> bool:
    """"No change = no model run": a monitor only fires when its list differs from the last run's."""
    marker = salon / "state" / owner / f".monitor-{name}"
    cur = " ".join(ids)
    prev = marker.read_text().strip() if marker.exists() else ""
    if cur == prev:
        return False
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(cur + "\n")
    return bool(ids)


# ---------------------------------------------------------------- deterministic scripts

def address_cleanup(today: date, salon: Path = SALON) -> int:
    """frontdesk-address-cleanup (Legal R-2/R-17, README routines): blank kind=booking addresses whose
    clear_after has passed. Saved addresses are never touched. Logs a count only."""
    path = salon / "state" / "private" / "addresses.csv"
    header, rows = _read_csv(path)
    n = 0
    for r in rows:
        ca = str(r.get("clear_after") or "")
        if r.get("kind") == "booking" and ca and ca <= today.isoformat() and not str(r.get("address", "")).startswith("[cleared"):
            r["address"] = f"[cleared {today.isoformat()}]"
            if "access_note" in r:
                r["access_note"] = ""
            n += 1
    if n:
        _write_csv(path, header, rows)
    log = salon / "logs" / "frontdesk" / "address-cleanup.log"
    log.parent.mkdir(parents=True, exist_ok=True)
    with log.open("a") as f:
        f.write(f"{today.isoformat()} cleared={n}\n")
    return n


def _rm_older(root: Path, days: int, now: float, pattern: str = "*") -> int:
    n = 0
    if not root.exists():
        return 0
    for p in root.rglob(pattern):
        try:
            if p.is_file() and now - p.stat().st_mtime > days * 86400:
                p.unlink()
                n += 1
        except OSError:
            continue
    return n


def _epoch(v, default: float) -> float:
    """Kanban timestamps: epoch seconds or ISO 8601. Unknown = default (never archived)."""
    if isinstance(v, (int, float)):
        return float(v)
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return default


def retention(today: date, salon: Path = SALON, home: Path = HOME, run=subprocess.run) -> dict:
    """Legal R-16..R-18 (+ R-19 counts), daily, no model run. Writes logs/retention/latest.json."""
    import time
    now = time.time()
    res: dict = {"date": today.isoformat()}
    # R-16 sessions older than 14 days (through the gateway when it is up), gateway logs, outbox drafts
    p = run([HERMES, "sessions", "prune", "--older-than", "14", "--yes"], capture_output=True, text=True, timeout=600)
    res["sessions_prune_exit"] = p.returncode
    res["logs_deleted"] = _rm_older(home / "logs", 14, now)
    res["outbox_deleted"] = _rm_older(salon / "outbox", 30, now)
    # R-17 client records 12 months after their last booking (and no booking since or ahead)
    header, custs = _read_csv(salon / "state" / "customers.csv")
    _, books = _read_csv(salon / "state" / "bookings.csv")
    last: dict[str, str] = {}
    for b in books:
        cid, d = b.get("customer_id", ""), b.get("date", "")
        if cid and d > last.get(cid, ""):
            last[cid] = d
    cutoff = (today - timedelta(days=365)).isoformat()
    keep = [c for c in custs if not (c.get("id") in last and last[c["id"]] < cutoff)]
    res["clients_deleted"] = len(custs) - len(keep)
    if res["clients_deleted"]:
        _write_csv(salon / "state" / "customers.csv", header, keep)
    # R-18 finished Kanban cards archived after 90 days
    archived = 0
    try:
        out = run([HERMES, "kanban", "list", "--status", "done", "--json"], capture_output=True, text=True,
                  timeout=120, check=True).stdout
        rows = json.loads(out)
        rows = rows.get("tasks", rows) if isinstance(rows, dict) else rows
        old = [t["id"] for t in rows if isinstance(t, dict) and t.get("id")
               and _epoch(t.get("completed_at"), now) < now - 90 * 86400]
        if old:
            run([HERMES, "kanban", "archive", *old], capture_output=True, text=True, timeout=120, check=True)
            archived = len(old)
    except (subprocess.SubprocessError, ValueError, OSError, TypeError):
        archived = -1
    res["cards_archived"] = archived
    # R-19 counts for the Manager's Monday brief
    _, addrs = _read_csv(salon / "state" / "private" / "addresses.csv")
    res["client_records"] = len(keep)
    res["addresses_purged"] = sum(1 for a in addrs if str(a.get("address", "")).startswith("[cleared"))
    out_dir = salon / "logs" / "retention"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "latest.json").write_text(json.dumps(res, indent=2) + "\n")
    with (out_dir / "retention.log").open("a") as f:
        f.write(json.dumps(res) + "\n")
    return res


def main(argv: list[str]) -> int:
    name = routine_name(argv[0])
    data = yaml.safe_load((SALON / "routines.yaml").read_text())
    now = _now(data.get("timezone"))
    if name == "retention":
        retention(now.date())
        return 0  # empty stdout: nothing delivered
    r = next((x for x in data.get("routines", []) if x.get("name") == name), None)
    if r is None:
        print(f"salon routine {name!r} not found in salon/routines.yaml")
        return 1
    owner = r["owner"]
    if r.get("kind") == "script":
        if name == "frontdesk-address-cleanup":
            address_cleanup(now.date())
            return 0
        print(f"salon routine {name!r} is kind: script but this image has no script for it")
        return 1
    extra = ""
    ids: list[str] | None = None
    if "inbox-sweep" in name or name == "marketing-reviews":
        ids = unprocessed_inbox(owner)
        label = "Unprocessed message ids"
    elif name == "frontdesk-day-end-check":
        ids = today_still_booked(now.date())
        label = "Today's bookings still marked booked"
    elif name == "manager-safety-checkin":
        ids = safety_due(now)
        label = "Bookings due a safety check-in"
    if ids is not None:
        if not changed(name, owner, ids):
            return 0  # nothing new: no card, no model run
        extra = f"\n{label}: " + ", ".join(ids)
    n_open = open_cards_for(owner)
    if n_open is not None and n_open >= MAX_OPEN_PER_OWNER:
        return 0  # the owner profile is behind; do not pile up cards (and spend)
    slot = now.strftime("%Y-%m-%dT%H:%M")
    body = (f"Routine `{name}` ({slot}, {data.get('timezone', 'local')}).\n\n"
            f"{' '.join(str(r['instruction']).split())}{extra}\n\n"
            f"Work in {SALON} (paths above are relative to it). Follow your SOUL and README section 5: "
            f"anything that needs the owner goes on an approval card; external sends are SIMULATED.")
    subprocess.run([HERMES, "kanban", "create", f"Routine: {name} {slot}", "--assignee", owner,
                    "--body", body, "--workspace", f"dir:{SALON}",
                    "--idempotency-key", f"salon:{name}:{slot}", "--created-by", "salon-routine"],
                   check=True, capture_output=True, text=True, timeout=60)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
