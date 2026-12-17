"""
SpendLens — Local Gmail IMAP Bank Alert Exporter (Python 3 stdlib only, zero pip installs)

Setup:
  1. Enable 2-Step Verification on your Google Account.
  2. Create a 16-character App Password at https://myaccount.google.com/apppasswords
  3. Set environment variables or create a `.env` file in this folder:
       GMAIL_USER=you@gmail.com
       GMAIL_APP_PASSWORD=xxxx xxxx xxxx xxxx
  4. Run: python gmail_sync.py
  5. Drag & drop the generated `gmail_spends.json` into SpendLens.
"""

import datetime
import email
import imaplib
import json
import os
import re
from email.header import decode_header
from email.utils import parsedate_to_datetime

DAYS_BACK = 35
SENDERS = [
    "hdfcbank", "icicibank", "sbi", "sbicard", "axisbank",
    "dcbbank", "bankofbaroda", "bobfinancial", "aubank",
    "hsbc", "amazon", "swiggy"
]
AMOUNT_RE = re.compile(r"(?:INR|Rs\.?|₹)\s*[0-9]", re.IGNORECASE)
SKIP_SUBJ_RE = re.compile(r"(otp|one time password|e-statement|statement is ready|offer)", re.IGNORECASE)


def load_env():
    env_path = os.path.join(os.path.dirname(__file__), ".env")
    if os.path.exists(env_path):
        with open(env_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def dec(val):
    if not val:
        return ""
    parts = decode_header(val)
    out = []
    for text, enc in parts:
        if isinstance(text, bytes):
            out.append(text.decode(enc or "utf-8", errors="replace"))
        else:
            out.append(str(text))
    return "".join(out)


def get_plain_body(msg):
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain" and "attachment" not in str(part.get("Content-Disposition")):
                payload = part.get_payload(decode=True)
                if payload:
                    return payload.decode(part.get_content_charset() or "utf-8", errors="replace")
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            return payload.decode(msg.get_content_charset() or "utf-8", errors="replace")
    return ""


def main():
    load_env()
    user = os.environ.get("GMAIL_USER")
    pwd = os.environ.get("GMAIL_APP_PASSWORD", "").replace(" ", "")
    if not user or not pwd:
        raise SystemExit("Please set GMAIL_USER and GMAIL_APP_PASSWORD in .env")

    since = (datetime.date.today() - datetime.timedelta(days=DAYS_BACK)).strftime("%d-%b-%Y")
    mail = imaplib.IMAP4_SSL("imap.gmail.com")
    mail.login(user, pwd)
    mail.select('"[Gmail]/All Mail"', readonly=True)

    status, data = mail.search(None, f'(SINCE "{since}")')
    if status != "OK":
        raise SystemExit("IMAP search failed.")

    ids = data[0].split()
    items = []
    for msg_id in ids:
        _, raw_hdr = mail.fetch(msg_id, "(BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])")
        hdr_msg = email.message_from_bytes(raw_hdr[0][1])
        sender = dec(hdr_msg.get("From", ""))
        subject = dec(hdr_msg.get("Subject", ""))
        if not any(s in sender.lower() for s in SENDERS):
            continue
        if SKIP_SUBJ_RE.search(subject):
            continue

        _, raw_full = mail.fetch(msg_id, "(RFC822)")
        full_msg = email.message_from_bytes(raw_full[0][1])
        body = get_plain_body(full_msg)[:2500]
        if not AMOUNT_RE.search(subject + " " + body):
            continue

        dt_str = hdr_msg.get("Date", "")
        try:
            iso_dt = parsedate_to_datetime(dt_str).isoformat()
        except Exception:
            iso_dt = datetime.datetime.now().isoformat()

        items.append({
            "subject": subject,
            "from": sender,
            "date": iso_dt,
            "body": body
        })

    mail.logout()
    out_path = os.path.join(os.path.dirname(__file__), "gmail_spends.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(items, f, indent=2, ensure_ascii=False)
    print(f"Exported {len(items)} bank/wallet alert emails to {out_path}")


if __name__ == "__main__":
    main()
