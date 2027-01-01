# Plane C Repository Rules (PUBLIC REPO — ZERO SECRETS EVER)

1. THIS REPOSITORY IS PUBLIC. ZERO credentials, `.env` files, customer PII, Stripe keys, Vercel tokens, R2/B2 keys, print manifests, or raw QR codes may EVER be committed or logged. GitHub Secret Scanning + Push Protection + `gitleaks` CI are mandatory on every push/PR.
2. Local development on the Mac Studio runs strictly against local Postgres/MinIO/mock adapters. All live Staging and Production credentials reside exclusively in GitHub Actions Protected Environments (separate Staging vs. Prod cloud accounts).
3. Every dependency install in CI MUST use `npm ci --ignore-scripts`.
4. No direct pushes to `main` after bootstrap. All feature work runs in isolated Git worktrees (`isolation: "worktree"`) and lands ONLY via the Overall Coordinator after 2-of-3 automated cross-family adversarial review (builder != reviewer) and green CI.
5. Customer media is strictly non-backed-up, uploaded via single-key staging grants (`staging/<order>/<gen>/<attempt>`), and deleted via terminal `DELETING` fence with `PROVISIONAL` -> `FINAL` external receipts.
6. Every mutation that can give access (pointer, reinstatement) uses two-phase Log A (R2) + Witness B (B2) + atomic `decisions/<op_id>.json` (`If-None-Match: *`) mutex; unwitnessed entries may restrict only, never expand access. A restriction is in the database first, blocks at once, and has no decision mutex: the worker then records it in both logs (`docs/db/cards.md`, "Withdrawn cards").
