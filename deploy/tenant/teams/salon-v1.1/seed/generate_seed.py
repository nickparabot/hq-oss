#!/usr/bin/env python3
"""Generate the DEMO data for the mobile salon team template (v1.1).

The business is real (Ayanda's Mobile Salon), but nothing about it is known yet.
Every business fact here is a DEMO stand-in until Ayanda answers
intake-ayanda.md, and each one is marked DEMO in business.json.
Clients, addresses, bookings and payments are FICTIONAL and stay fictional
(README section 9). Phone numbers use +263 77 000 0xxx; addresses are
"<n> Demo Lane, Zone X (fictional)". Zones are letters, not real places.

Usage:
    python3 generate_seed.py                    # past week 2026-10-26..31, next week 2026-11-02..07
    python3 generate_seed.py --start 2026-11-09 # shift the "next week" to start on that Monday

Deterministic: the same --start always gives the same files (random.Random(11)).
Writes CSV/JSON next to this script and ../answer_key/books_past_week.json.
Standard library only.
"""
import argparse
import csv
import json
import random
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent

# ---- DEMO business rules (replace from Ayanda's intake answers; see business.json) ----
DAY_START, DAY_END = 8 * 60, 18 * 60  # leaves home 08:00, packed up by 18:00
WORK_DAYS = [1, 2, 3, 4, 5]           # Tue-Sat (0=Mon)
MAX_PER_DAY = 3
SETUP, PACKDOWN, SLACK = 15, 15, 15   # minutes: set up before start, pack down after end, spare between jobs
STEP = 15                              # start times on the quarter hour

ZONES = {
    # id: (name, travel_fee_usd, served)
    "ZA": ("Zone A (demo)", 3, True),
    "ZB": ("Zone B (demo)", 5, True),
    "ZC": ("Zone C (demo)", 8, True),
    "ZD": ("Zone D (demo)", 12, True),
    "ZX": ("Zone X (demo, not served)", None, False),
}
# One-way drive in minutes. HOME = Ayanda's base. Same zone = 10.
TRAVEL = {
    ("HOME", "ZA"): 15, ("HOME", "ZB"): 25, ("HOME", "ZC"): 35, ("HOME", "ZD"): 50,
    ("ZA", "ZB"): 20, ("ZA", "ZC"): 30, ("ZA", "ZD"): 45,
    ("ZB", "ZC"): 20, ("ZB", "ZD"): 35, ("ZC", "ZD"): 25,
}


def travel(a, b):
    if a == b:
        return 10
    return TRAVEL.get((a, b)) or TRAVEL[(b, a)]


SERVICES = [
    # id, name, category, minutes, price_usd, price_note, kit (sku:qty;...)
    ("SV01", "Cornrows, straight back (own hair)", "braids", 60, 20, "", "SK06:1"),
    ("SV02", "Cornrows, freestyle design (own hair)", "braids", 90, 30, "", "SK06:1"),
    ("SV03", "Knotless braids, medium, fix only", "braids", 240, 50, "Client buys the braiding hair", "SK06:1;SK07:1"),
    ("SV04", "Knotless braids, medium, fix and supply", "braids", 240, 65, "Includes 3 packs braiding hair", "SK01:3;SK06:1;SK07:1"),
    ("SV05", "Box braids, long, fix only", "braids", 270, 60, "Client buys the braiding hair", "SK06:1;SK07:1"),
    ("SV06", "Kids cornrows (under 12)", "braids", 60, 15, "", "SK06:1"),
    ("SV07", "Wig install and styling", "wigs", 90, 40, "Client brings the wig", "SK08:1;SK09:1"),
    ("SV08", "Locs retwist", "locs", 120, 30, "", "SK10:0.1"),
]

FIRST = ["Tariro", "Ruvimbo", "Kudzai", "Tatenda", "Vimbai", "Rumbi", "Shamiso", "Anesu",
         "Fadzai", "Nokuthula", "Thandeka", "Rutendo", "Panashe", "Mufaro", "Chiedza", "Tinashe",
         "Ropafadzo", "Tafadzwa", "Kuziva", "Mazvita", "Zodwa", "Yeukai", "Nomsa", "Chenai",
         "Danai", "Gamuchirai", "Lindiwe", "Makanaka", "Nyarai", "Rufaro"]

SUPPLIERS = [
    # id, name, phone, email, lead_days, min_order_usd, terms, notes
    ("SP01", "Demo Hair Wholesale (fictional)", "+263 77 000 0201", "orders@demo-hair-wholesale.example",
     1, 20, "Cash or EcoCash on collection", "Braiding hair, wig caps, edge control. Ayanda collects."),
    ("SP02", "Demo Beauty Supplies (fictional)", "+263 77 000 0202", "sales@demo-beauty-supplies.example",
     3, 30, "EcoCash before delivery", "Gel, mousse, gloves, sanitiser. Delivers Tue and Fri."),
]

# sku, name, type, unit, on_hand, reorder_point, reorder_qty, unit_cost, retail, supplier, always_pack
# type: tool = checked, not used up; consumable = used per service; retail = sold to clients
KIT = [
    ("SK01", "Braiding hair, pre-stretched, black #1", "consumable", "pack", 2, 9, 30, 1.50, 3.00, "SP01", "no"),
    ("SK02", "Braiding hair, pre-stretched, #1B", "retail", "pack", 12, 6, 30, 1.50, 3.00, "SP01", "no"),
    ("SK03", "Edge control 100ml (retail)", "retail", "jar", 6, 4, 10, 2.50, 6.00, "SP01", "yes"),
    ("SK04", "Leave-in conditioner 250ml (retail)", "retail", "bottle", 2, 3, 6, 3.50, 8.00, "SP02", "yes"),
    ("SK05", "Disposable gloves (box of 100)", "consumable", "box", 1, 1, 2, 6.00, 0, "SP02", "yes"),
    ("SK06", "Neck strips + disposable cape (pack of 10)", "consumable", "pack", 2, 2, 4, 2.00, 0, "SP02", "yes"),
    ("SK07", "Braiding mousse 250ml", "consumable", "can", 2, 2, 4, 4.00, 0, "SP02", "yes"),
    ("SK08", "Wig caps (pack of 2)", "consumable", "pack", 3, 2, 6, 1.00, 0, "SP01", "no"),
    ("SK09", "Wig glue / adhesive", "consumable", "bottle", 1, 1, 2, 7.00, 0, "SP01", "no"),
    ("SK10", "Locs gel 500ml", "consumable", "tub", 1, 1, 2, 5.00, 0, "SP02", "no"),
    ("SK11", "Hand sanitiser 500ml", "consumable", "bottle", 1, 1, 2, 3.00, 0, "SP02", "yes"),
    ("TL01", "Folding chair + cushion", "tool", "item", 1, 0, 0, 0, 0, "", "yes"),
    ("TL02", "Combs, clips, scissors, rat-tail set", "tool", "set", 1, 0, 0, 0, 0, "", "yes"),
    ("TL03", "Extension lead + adaptor", "tool", "item", 1, 0, 0, 0, 0, "", "yes"),
    ("TL04", "Rechargeable ring light / torch (charged)", "tool", "item", 1, 0, 0, 0, 0, "", "yes"),
    ("TL05", "Hot water flask (for dipping braid ends)", "tool", "item", 1, 0, 0, 0, 0, "", "no"),
    ("TL06", "Mirror, towels x2, spray bottle", "tool", "set", 1, 0, 0, 0, 0, "", "yes"),
    ("TL07", "Card reader / phone charged + power bank", "tool", "item", 1, 0, 0, 0, 0, "", "yes"),
]
KIT_FOR = {"SV05": ["TL05"], "SV03": ["TL05"], "SV04": ["TL05"]}  # extra tools by service

METHODS = [("ecocash", 0.55), ("cash_usd", 0.35), ("card", 0.10)]  # DEMO mix


def hhmm(m):
    return f"{m // 60:02d}:{m % 60:02d}"


def up(m):
    return -(-m // STEP) * STEP


def pick_method(rng):
    r, acc = rng.random(), 0.0
    for m, p in METHODS:
        acc += p
        if r <= acc:
            return m
    return METHODS[-1][0]


def build(start_next, seed=11):
    rng = random.Random(seed)
    start_past = start_next - timedelta(days=7)
    served = [z for z, v in ZONES.items() if v[2]]

    customers = []
    for i, first in enumerate(FIRST):
        cid = f"CU{i + 1:02d}"
        customers.append({
            "id": cid, "name": f"{first} Demo", "phone": f"+263 77 000 0{101 + i:03d}",
            "zone": served[i % len(served)],
            "preferred_channel": rng.choice(["whatsapp", "whatsapp", "whatsapp", "instagram"]),
            "marketing_opt_in": "yes" if i % 4 != 3 else "no",
            "address_saved": "yes" if i % 3 == 0 else "no",   # client agreed to keep the address for next time
            "visits_before": rng.choice([0, 1, 2, 4, 6]) if i > 1 else 0,
            "notes": "",
        })
    customers[0]["notes"] = "Prefers morning appointments."
    customers[4]["notes"] = "Two no-shows in September (fictional history). Deposit always."
    customers[11]["notes"] = "Asked not to receive promotions."
    customers[11]["marketing_opt_in"] = "no"
    by_zone = {z: [c for c in customers if c["zone"] == z] for z in served}

    bookings, txns, addresses = [], [], []
    bk = tx = 0
    seen_before = set()  # clients Ayanda has visited during the seeded past week
    for week_start, past in ((start_past, True), (start_next, False)):
        used = set()
        for day in WORK_DAYS:
            d = week_start + timedelta(days=day)
            zs = sorted(rng.sample(served, rng.choice([1, 2, 2])), key=lambda z: travel("HOME", z))
            n = rng.choice([1, 2, 2, 3, 3])
            plan = [zs[min(k * len(zs) // n, len(zs) - 1)] for k in range(n)]
            where, free_at = "HOME", DAY_START
            for z in plan:
                s = rng.choice(SERVICES)
                start = up(free_at + travel(where, z) + SETUP + (rng.choice([0, 0, 15, 30]) if where != "HOME" else 0))
                if start + s[3] + PACKDOWN > DAY_END:
                    break
                pool = [c for c in by_zone[z] if c["id"] not in used]
                if not pool:
                    break
                cust = rng.choice(pool)
                used.add(cust["id"])
                bk += 1
                bid = f"BK{bk:03d}"
                first_time = cust["visits_before"] == 0 and cust["id"] not in seen_before
                status = "booked"
                if past:
                    status = "no_show" if rng.random() < 0.15 else "completed"
                    if status == "completed":
                        seen_before.add(cust["id"])
                fee = ZONES[z][1]
                deposit = 10 if (first_time or s[4] >= 50 or "Deposit always" in cust["notes"]) else 0
                bookings.append({
                    "id": bid, "date": d.isoformat(), "start": hhmm(start), "end": hhmm(start + s[3]),
                    "arrive_from": hhmm(start - SETUP), "service_id": s[0], "customer_id": cust["id"],
                    "zone": z, "first_visit_here": "yes" if first_time else "no",
                    "channel": cust["preferred_channel"], "status": status,
                    "price_usd": s[4], "travel_fee_usd": fee, "deposit_usd": deposit,
                    "deposit_paid": ("yes" if deposit and (past or rng.random() < 0.6) else ("no" if deposit else "")),
                    "confirmed": "yes" if past else rng.choice(["yes", "no", ""]),
                })
                if cust["address_saved"] == "no":
                    addresses.append({"key": bid, "kind": "booking", "address": f"{rng.randint(2, 98)} Demo Lane, Zone {z[1]} (fictional)",
                                      "access_note": rng.choice(["", "Blue gate, ring on arrival", "Flat 3, second floor", "Park on the street"]),
                                      "clear_after": (d + timedelta(days=7)).isoformat()})
                if past and deposit:  # deposit paid by EcoCash the day before; applied to the price, or kept on a no-show
                    tx += 1
                    txns.append({"id": f"TX{tx:03d}", "date": (d - timedelta(days=1)).isoformat(), "time": "18:00", "booking_id": bid,
                                 "kind": "deposit", "item": s[0], "amount_usd": deposit, "method": "ecocash"})
                if past and status == "completed":
                    end = hhmm(start + s[3])
                    for kind, item, amt in (("service_balance", s[0], s[4] - deposit), ("travel", z, fee)):
                        tx += 1
                        txns.append({"id": f"TX{tx:03d}", "date": d.isoformat(), "time": end, "booking_id": bid,
                                     "kind": kind, "item": item, "amount_usd": amt, "method": pick_method(rng)})
                    if rng.random() < 0.25:
                        item = rng.choice([x for x in KIT if x[2] == "retail"])
                        tx += 1
                        txns.append({"id": f"TX{tx:03d}", "date": d.isoformat(), "time": end, "booking_id": bid,
                                     "kind": "product", "item": item[0], "amount_usd": item[8], "method": pick_method(rng)})
                where, free_at = z, start + s[3] + PACKDOWN + SLACK

    for c in customers:
        if c["address_saved"] == "yes":
            addresses.append({"key": c["id"], "kind": "saved", "address": f"{rng.randint(2, 98)} Demo Lane, Zone {c['zone'][1]} (fictional)",
                              "access_note": "", "clear_after": ""})

    # Sanity: one person, one place at a time. Gap between jobs covers pack-down, drive, slack and set-up.
    days = {}
    for b in bookings:
        days.setdefault(b["date"], []).append(b)
    mins = lambda s: int(s[:2]) * 60 + int(s[3:])
    for d, bs in days.items():
        bs.sort(key=lambda b: b["start"])
        assert mins(bs[0]["start"]) - SETUP - travel("HOME", bs[0]["zone"]) >= DAY_START, d
        for a, b in zip(bs, bs[1:]):
            need = PACKDOWN + travel(a["zone"], b["zone"]) + SLACK + SETUP
            assert mins(b["start"]) - mins(a["end"]) >= need, f"too tight {d} {a['id']}->{b['id']}"
        assert mins(bs[-1]["end"]) + PACKDOWN <= DAY_END, d

    dd = lambda n: (start_past + timedelta(days=n)).isoformat()
    expenses = [
        {"id": "EX01", "date": dd(1), "category": "fuel", "amount_usd": 30, "payee": "Fuel station", "method": "cash_usd", "note": "DEMO"},
        {"id": "EX02", "date": dd(4), "category": "fuel", "amount_usd": 25, "payee": "Fuel station", "method": "ecocash", "note": "DEMO"},
        {"id": "EX03", "date": dd(2), "category": "stock", "amount_usd": 22.5, "payee": "SP01", "method": "ecocash", "note": "15 packs braiding hair #1"},
        {"id": "EX04", "date": dd(3), "category": "data", "amount_usd": 10, "payee": "Mobile data bundle", "method": "ecocash", "note": "WhatsApp + Instagram"},
        {"id": "EX05", "date": dd(5), "category": "vehicle", "amount_usd": 15, "payee": "Car wash and parking", "method": "cash_usd", "note": "DEMO"},
    ]
    quotes = [
        {"id": "QT01", "date": dd(4), "supplier_id": "SP01", "sku": "SK01", "qty": 30, "unit_usd": 1.50, "total_usd": 45.00, "valid_until": dd(11), "delivery": "Collect"},
        {"id": "QT02", "date": dd(5), "supplier_id": "SP02", "sku": "SK05", "qty": 2, "unit_usd": 6.00, "total_usd": 12.00, "valid_until": dd(12), "delivery": "Fri delivery, US$3 under US$30"},
    ]
    return customers, bookings, txns, expenses, quotes, addresses


def write_csv(name, rows, fields=None):
    fields = fields or list(rows[0].keys())
    with open(HERE / name, "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=fields, lineterminator="\n")
        w.writeheader()
        w.writerows(rows)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--start", help="Monday that starts the upcoming (booked) week, YYYY-MM-DD", default="2026-11-02")
    a = ap.parse_args()
    start = date.fromisoformat(a.start)
    assert start.weekday() == 0, "--start must be a Monday"
    # Pick the first seed that gives a useful test week: at least one no-show (with a deposit) in the
    # past week, a two-zone day and an unpaid deposit in the upcoming week. Deterministic.
    for seed in range(11, 500):
        customers, bookings, txns, expenses, quotes, addresses = build(start, seed)
        past = [b for b in bookings if b["date"] < start.isoformat()]
        nxt = [b for b in bookings if b["date"] >= start.isoformat()]
        zdays = {}
        for b in nxt:
            zdays.setdefault(b["date"], set()).add(b["zone"])
        if (any(b["status"] == "no_show" and b["deposit_usd"] for b in past)
                and sum(1 for b in past if b["status"] == "no_show") <= 2
                and any(len(v) > 1 for v in zdays.values())
                and any(b["deposit_paid"] == "no" for b in nxt) and len(nxt) >= 9):
            break

    write_csv("services.csv", [dict(zip(["id", "name", "category", "duration_min", "price_usd", "price_note", "kit_per_service"], s)) for s in SERVICES])
    write_csv("zones.csv", [{"id": z, "name": v[0], "travel_fee_usd": "" if v[1] is None else v[1], "served": "yes" if v[2] else "no",
                             "drive_min_from_home": travel("HOME", z) if v[2] else ""} for z, v in ZONES.items()])
    zl = ["HOME"] + [z for z, v in ZONES.items() if v[2]]
    write_csv("travel_minutes.csv", [{"from": x, **{y: (0 if x == y and x == "HOME" else travel(x, y)) for y in zl}} for x in zl])
    write_csv("customers.csv", customers)
    write_csv("bookings.csv", bookings)
    write_csv("addresses.csv", addresses)
    write_csv("transactions.csv", txns)
    write_csv("expenses.csv", expenses)
    write_csv("suppliers.csv", [dict(zip(["id", "name", "phone", "email", "lead_time_days", "min_order_usd", "payment_terms", "notes"], s)) for s in SUPPLIERS])
    write_csv("supplier_quotes.csv", quotes)
    write_csv("kit.csv", [dict(zip(["sku", "name", "type", "unit", "on_hand", "reorder_point", "reorder_qty", "unit_cost_usd", "retail_price_usd", "supplier_id", "always_pack"], k))
                          | {"extra_for_services": ";".join(s for s, t in KIT_FOR.items() if k[0] in t)} for k in KIT])

    # Answer key for success measure 4 (README section 11). Do NOT copy into the tenant.
    by_method, by_kind = {}, {}
    for t in txns:
        amt = float(t["amount_usd"])
        by_method[t["method"]] = round(by_method.get(t["method"], 0) + amt, 2)
        by_kind[t["kind"]] = round(by_kind.get(t["kind"], 0) + amt, 2)
    past = [b for b in bookings if b["date"] < start.isoformat()]
    ns = [b for b in past if b["status"] == "no_show"]
    ns_drive = 0
    for b in ns:  # minutes driven to a no-show: from the previous job (or home) to this zone
        prev = [x for x in past if x["date"] == b["date"] and x["start"] < b["start"]]
        ns_drive += travel(prev[-1]["zone"] if prev else "HOME", b["zone"])
    key = {"week": f"{(start - timedelta(days=7)).isoformat()}..{(start - timedelta(days=2)).isoformat()}",
           "takings_total_usd": round(sum(by_method.values()), 2), "takings_by_method_usd": by_method,
           "takings_by_kind_usd": by_kind,
           "takings_by_zone_usd": {z: round(sum(float(t["amount_usd"]) for t in txns
                                                 if next(b for b in bookings if b["id"] == t["booking_id"])["zone"] == z), 2)
                                   for z in sorted({b["zone"] for b in past})},
           "expenses_total_usd": round(sum(e["amount_usd"] for e in expenses), 2),
           "completed_jobs": sum(1 for b in past if b["status"] == "completed"),
           "no_shows": len(ns), "no_show_ids": [b["id"] for b in ns],
           "no_show_value_lost_usd": sum(b["price_usd"] + b["travel_fee_usd"] for b in ns),
           "no_show_deposits_kept_usd": sum(b["deposit_usd"] for b in ns),
           "no_show_drive_minutes_lost": ns_drive}
    kd = HERE.parent / "answer_key"
    kd.mkdir(exist_ok=True)
    (kd / "books_past_week.json").write_text(json.dumps(key, indent=2) + "\n")

    meta = {"generated_by": "generate_seed.py", "version": "v1.1-mobile", "rng_seed": seed, "upcoming_week_start": start.isoformat(),
            "past_week_start": (start - timedelta(days=7)).isoformat(),
            "counts": {"bookings": len(bookings), "transactions": len(txns), "customers": len(customers), "addresses": len(addresses)},
            "fictional_clients": True, "business_facts": "DEMO until intake-ayanda.md is answered"}
    (HERE / "_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    print(json.dumps(meta))


if __name__ == "__main__":
    main()
