# SpendLens — Local Personal Spend & Wallet Tracker

100% local, zero-install personal expense analyzer built for Indian banks, Axio CSV exports, sub-₹500 Gmail alerts, and credit-card gift-card/wallet spends.

## Quick Start
1. Double-click **`index.html`** (opens right in Chrome/Edge) — OR double-click **`start.bat`** to run a local server on `http://localhost:8787`.
2. Go to **Import & Gmail Sync** and drag-and-drop your Axio `.csv` report.
3. Click **Edit** on any transaction to fix its category, mark it as a Wallet Top-up/Transfer/CC Bill, and check **Remember for this merchant** so it's fixed permanently.

## Capturing Sub-₹500 Bank Emails (Gmail)
- **Option A (Zero installs — Recommended)**: Copy `gmail_sync.gs` into [script.google.com](https://script.google.com), run `exportBankEmails()`, download `gmail_spends.json` from Google Drive, and drop it into SpendLens.
- **Option B (Local Python IMAP)**: Add `GMAIL_USER` and `GMAIL_APP_PASSWORD` to a `.env` file and run `python gmail_sync.py`.
- **Option C (Quick Paste)**: Paste any bank alert email directly in the **Import & Gmail Sync** tab.
