#!/usr/bin/env python3
"""
Generate Places records AND the reference verdicts from find_vendors.py v3.

This is the golden-file half of the port test. It imports the real v3 module
and calls its real functions, so the expected output is not something I wrote
down — it is what the CLI actually decides.

    python3 test/fixtures/gen_places.py path/to/find_vendors_v3.py > cases.json
"""
import importlib.util
import json
import random
import sys
from pathlib import Path


def load_v3(path):
    spec = importlib.util.spec_from_file_location("fv3", path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["fv3"] = mod
    spec.loader.exec_module(mod)
    return mod


def make_cases(n=400, seed=20260821):
    """Records shaped like real Places responses, weighted toward the edges."""
    rnd = random.Random(seed)
    names = ["Acme Plumbing", "Reliable HVAC", "  Padded Roofing  ", "",
             "Fargo Electric Co", "Twin City Handyman"]
    states = ["MN", "ND", "TX", "AR", "VA", "WA", ""]
    hosts = [
        "https://acmeplumbing.com", "http://www.reliablehvac.com",
        "https://angi.com/pro/123",          # exact blocklist hit
        "https://pro.angi.com/listing",      # SUBDOMAIN — v3 suffix match
        "https://notangi.com",               # must NOT be blocked
        "https://facebook.com/somepage",
        "https://sub.deep.example-plumber.net",
        "acmeplumbing.com",                  # no scheme
        "", None,
    ]
    cases = []
    for i in range(n):
        st = rnd.choice(states)
        zipish = f"{rnd.randint(10000, 99999)}"
        use_components = rnd.random() < 0.7
        addr_variants = [
            f"{rnd.randint(1,999)} Main St, Springfield, {st} {zipish}, USA" if st else
            f"{rnd.randint(1,999)} Main St, Springfield, USA",
            f"Springfield, {st}, USA" if st else "Springfield, USA",   # no ZIP
            "",
        ]
        raw = {
            "id": f"place-{i}",
            "displayName": {"text": rnd.choice(names)},
            "formattedAddress": rnd.choice(addr_variants),
            "nationalPhoneNumber": rnd.choice(["(555) 123-4567", ""]),
            "websiteUri": rnd.choice(hosts),
            "rating": rnd.choice([None, 0, 3.2, 4.2, 4.3, 4.4, 5.0]),
            "userRatingCount": rnd.choice([None, 0, 1, 14, 15, 16, 250]),
            "businessStatus": "OPERATIONAL",
        }
        if use_components and st:
            raw["addressComponents"] = [
                {"longText": "Springfield", "shortText": "Springfield", "types": ["locality"]},
                {"longText": st, "shortText": st, "types": ["administrative_area_level_1"]},
            ]
        raw = {k: v for k, v in raw.items() if v is not None}
        cases.append(raw)
    return cases


def main():
    v3 = load_v3(sys.argv[1] if len(sys.argv) > 1 else "find_vendors_v3.py")
    cases = make_cases()

    # Same thresholds on both sides.
    settings = v3.Settings()
    settings.min_rating = 4.3
    settings.min_reviews = 15

    out = []
    for raw in cases:
        for state_filter in ["", "MN", "TX"]:
            settings.state = state_filter
            v = v3.parse_place(raw, "Springfield, XX")
            ok, why = v3.vendor_passes(v, settings)
            out.append({
                "raw": raw,
                "state_filter": state_filter,
                "expect": {
                    "name": v.name,
                    "state": v.state,
                    "domain": v.domain,
                    "rating": v.rating,
                    "reviews": v.reviews,
                    "ok": ok,
                    "reason": why,
                },
            })

    json.dump({
        "generated_by": "find_vendors.py v3 vendor_passes/parse_place",
        "min_rating": settings.min_rating,
        "min_reviews": settings.min_reviews,
        "blocklist": sorted(v3.BLOCKED_DOMAINS),
        "cases": out,
    }, sys.stdout, indent=1)


if __name__ == "__main__":
    main()
