#!/usr/bin/env python3
"""
Generate email cases AND reference verdicts by calling find_vendors.py v3's own
syntax_ok(), is_noise(), classify() and evaluate().

    python3 test/fixtures/gen_emails.py path/to/find_vendors_v3.py > cases.json
"""
import importlib.util, itertools, json, sys

def load(path):
    spec = importlib.util.spec_from_file_location("fv3", path)
    m = importlib.util.module_from_spec(spec); sys.modules["fv3"] = m
    spec.loader.exec_module(m); return m

v3 = load(sys.argv[1])

LOCALS = ["dave", "d.smith", "no-reply", "noreply", "no.reply", "postmaster",
          "info", "in-fo", "office", "sales", "customerservice", "customer.service",
          "test", "user", "123", "a", "ab", "hero.jpg", "logo@2x", "abuse",
          "estimates", "scheduling", "MixedCase", "with+plus", "under_score"]
DOMAINS = ["acmeplumbing.com", "mail.acmeplumbing.com", "notacmeplumbing.com",
           "gmail.com", "yahoo.com", "mailinator.com", "sentry.io",
           "wixpress.com", "squarespace.com", "angi.com", "pro.angi.com",
           "example.com", "acmeplumbing.png", "sub.deep.co.uk", "x.c", "acme"]
SITES = ["acmeplumbing.com", "", "otherco.com"]

raw_extra = [" Dave@AcmePlumbing.com ", "info@acmeplumbing.com.", "a@b..com",
             "logo@2x.png", "icon@3x.jpg", ".lead@acme.com", "lead.@acme.com",
             "two@@acme.com", "no-at-sign", "x@y.z", "verylong" + "a"*70 + "@acme.com"]

settings = v3.Settings()
cases = []
for local, domain, site in itertools.product(LOCALS, DOMAINS, SITES):
    cases.append((f"{local}@{domain}", site))
for r in raw_extra:
    for site in SITES:
        cases.append((r, site))

out = []
for raw, site in cases:
    addr = raw.strip().strip(".,;:").lower()
    rec = {"raw": raw, "site": site,
           "normalised": addr,
           "syntax_ok": bool(v3.syntax_ok(addr)) if addr.count("@") == 1 else False}
    # is_noise assumes exactly one '@'
    rec["is_noise"] = bool(v3.is_noise(addr)) if rec["syntax_ok"] else None
    if rec["syntax_ok"]:
        kind, conf = v3.classify(addr, site)
        rec["kind"], rec["confidence"] = kind, conf
    else:
        rec["kind"] = rec["confidence"] = None
    out.append(rec)

json.dump({
    "generated_by": "find_vendors.py v3 syntax_ok/is_noise/classify",
    "sets": {
        "noise_domains": sorted(v3.NOISE_DOMAINS),
        "blocked_domains": sorted(v3.BLOCKED_DOMAINS),
        "undeliverable_prefixes": sorted(v3.UNDELIVERABLE_PREFIXES),
        "role_prefixes": sorted(v3.ROLE_PREFIXES),
        "disposable_domains": sorted(v3.DISPOSABLE_DOMAINS),
        "free_email_domains": sorted(v3.FREE_EMAIL_DOMAINS),
    },
    "cases": out,
}, sys.stdout)
