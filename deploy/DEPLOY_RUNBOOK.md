# PrintFlow ₹0/Month Production Deployment Runbook

## Architecture (₹0/month Fixed Cost)
- **Frontend PWA (`apps/web/public`):** Cloudflare Pages (unlimited bandwidth, free SSL, zero build step).
- **Backend API + PostgreSQL 16/PostGIS + Caddy HTTPS:** Oracle Cloud Always Free (Ampere A1: 4 OCPUs, 24 GB RAM, 200 GB disk, 10 TB/mo egress).
- **Document Storage & Encrypted DB Backups:** Cloudflare R2 (10 GB free, ₹0 egress). Set a **1-day lifecycle auto-delete rule** on the documents bucket (`orig/` & `verified/`).
- **Payments:** Razorpay Live Mode (₹0 setup/monthly fee; standard MDR per transaction).
- **Shop PC Print Agent:** `apps/print-agent-node/agent.mjs` running on signed `node.exe` (100% Windows 11 Smart App Control safe, ₹0 signing cost).

## 1. Cloudflare R2 Setup
1. Create private bucket `printflow-docs-prod` (set Lifecycle Rule: delete objects after **1 day**).
2. Create private bucket `printflow-backups-prod` (set Lifecycle Rule: delete objects after **30 days**).
3. Create an R2 API Token (Object Read & Write) and save `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

## 2. Razorpay Webhook Setup
1. In Razorpay Dashboard -> Developers -> Webhooks -> Add New Webhook:
   - URL: `https://api.yourdomain.com/webhooks/razorpay`
   - Events: `payment.captured`, `payment.failed`, `refund.processed`
   - Secret: Generate a 32+ char secret and store as `RAZORPAY_WEBHOOK_SECRET`.

## 3. Oracle Cloud Always Free VM Launch
1. Provision Ubuntu 24.04 ARM64 VM (Ampere A1), open ports `80` and `443` in Security List & `ufw`.
2. Install Docker + Docker Compose, clone the repo into `/home/ubuntu/printflow`.
3. Create `.env.prod` with fresh 64-char hex secrets (`JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `GUEST_COOKIE_SECRET`), `NODE_ENV=production`, `APP_URL=https://yourdomain.com`, `API_URL=https://api.yourdomain.com`, R2 keys, and Razorpay keys.
4. Run migrations & boot stack:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml up -d --build
   ```
5. Schedule daily encrypted backups via `crontab -e`:
   ```cron
   0 2 * * * /home/ubuntu/printflow/deploy/backup-postgres-to-r2.sh >> /var/log/printflow-backup.log 2>&1
   ```

## 4. Cloudflare Pages Frontend Deploy
1. Connect Git repo to Cloudflare Pages.
2. Build command: *(leave empty)* | Output directory: `apps/web/public`.
3. Point `yourdomain.com` to Cloudflare Pages and `api.yourdomain.com` A-record to your Oracle VM IP.

## 5. Pilot Print Shop Onboarding (Pune)
1. Shopkeeper registers on `https://yourdomain.com` -> Super Admin approves shop.
2. Shopkeeper mints a 10-minute Agent Pairing Code in the Shopkeeper Dashboard.
3. On the shop's Windows 11 PC (with Node.js installed):
   ```powershell
   node apps/print-agent-node/agent.mjs --pair <CODE> --api https://api.yourdomain.com
   node apps/print-agent-node/agent.mjs
   ```
4. Print the shop's QR poster pointing to `https://yourdomain.com/?qr=<qrSlug>` and place it at the counter!
