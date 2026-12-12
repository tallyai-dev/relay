#!/usr/bin/env bash
# Registers Relay's Calendly webhook (booked / canceled / no-show / no-show removed).
# Run from your Mac:  bash scripts/calendly-webhook-setup.sh
# Asks for a Calendly personal access token, replaces any existing subscription that
# points at Relay (user- or organization-level), and puts a new signing key on the
# clipboard for Netlify's CALENDLY_WEBHOOK_SIGNING_KEY. Nothing is saved to disk.
set -euo pipefail
read -rsp "Paste your Calendly personal access token (hidden), then press Return: " CALENDLY_TOKEN; echo
export CALENDLY_TOKEN
python3 - <<'PY'
import json, os, secrets, subprocess, sys
URL = "https://tallyai-relay.netlify.app/api/calendly/webhook"
API = "https://api.calendly.com"
TOK = os.environ["CALENDLY_TOKEN"].strip()
EVENTS = ["invitee.created", "invitee.canceled", "invitee_no_show.created", "invitee_no_show.deleted"]

def call(method, url, body=None):
    # curl (not urllib): the python.org Python on macOS often has no CA certificates.
    cmd = ["curl", "-sS", "-X", method, url, "-H", f"Authorization: Bearer {TOK}",
           "-H", "Content-Type: application/json", "-w", "\n%{http_code}"]
    if body is not None: cmd += ["--data-binary", json.dumps(body)]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        print(f"\n❌ Couldn't reach Calendly: {p.stderr.strip()}"); sys.exit(1)
    raw, _, code = p.stdout.rpartition("\n")
    try: data = json.loads(raw) if raw.strip() else {}
    except Exception: data = {"raw": raw[:500]}
    return int(code), data

def die(step, status, data):
    print(f"\n❌ Calendly said no at '{step}' (HTTP {status}):")
    print("   " + json.dumps(data)[:600])
    if status in (401, 403):
        print("   → The token is wrong or lacks permission. Make a new token with Users: read and Webhooks: read + write (or full access).")
    sys.exit(1)

s, me = call("GET", f"{API}/users/me")
if s != 200: die("who am I", s, me)
user = me["resource"]["uri"]; org = me["resource"]["current_organization"]
print(f"Calendly account: {me['resource'].get('email', user)}")

removed = 0
for scope in ("user", "organization"):
    q = f"{API}/webhook_subscriptions?organization={org}&scope={scope}&count=100" + (f"&user={user}" if scope == "user" else "")
    s, lst = call("GET", q)
    if s != 200:
        print(f"   (couldn't list {scope}-level webhooks: HTTP {s} — skipping)")
        continue
    for sub in lst.get("collection", []):
        if sub.get("callback_url", "").rstrip("/") == URL:
            ds, dd = call("DELETE", sub["uri"])
            if ds not in (200, 204): die(f"remove old {scope}-level webhook", ds, dd)
            removed += 1
            print(f"Removed old {scope}-level webhook (events: {', '.join(sub.get('events', []))})")
if not removed: print("No old Relay webhook found.")

key = secrets.token_hex(32)
body = {"url": URL, "events": EVENTS, "organization": org, "user": user, "scope": "user", "signing_key": key}
s, res = call("POST", f"{API}/webhook_subscriptions", body)
if s not in (200, 201): die("create webhook", s, res)
r = res["resource"]
print(f"✅ Webhook created — state: {r['state']} — events: {', '.join(r['events'])}")
try:
    subprocess.run(["pbcopy"], input=key.encode(), check=True)
    print("The signing key is now on your clipboard (not shown here).")
except Exception:
    print(f"Signing key (put in Netlify as CALENDLY_WEBHOOK_SIGNING_KEY): {key}")
PY
