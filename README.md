# 💎 Kira Custom Jewelry — Custom Jewelry Workflow Management Platform

A workflow management platform for Kira Custom Jewelry's custom order pipeline — replacing spreadsheet-based tracking with a real-time, role-aware system covering CAD design, SKU generation, India manufacturing, US setting/repair, stone sourcing, ERP (RightClick) hand-off, and customer-facing order tracking.

---

## 🗂️ Project Structure

```
jewelflow-os/                     # actual project root is one level deeper: jewelflow-os/jewelflow-os/
├── frontend/                      # Next.js 14 (Pages Router) + React 18 + TypeScript
│   ├── src/
│   │   ├── pages/                 # dashboard, orders (list / kanban / [id]), cad, manufacturing,
│   │   │                          # repairs, stone, reports, customers, todos, settings,
│   │   │                          # audit-log, import, email-replies,
│   │   │                          # customer/orders (customer portal),
│   │   │                          # track/[token], survey/[token], feedback/[token] (public, no login),
│   │   │                          # custom/exclusive-custom-designs, custom/limitless-fish (intake forms)
│   │   ├── components/            # layout/, orders/, dashboard/, reports/, StlViewer,
│   │   │                          # ThreeDmViewer (rhino3dm + three.js CAD preview), assistant chat
│   │   ├── store/                 # Zustand global state
│   │   ├── utils/, types/, styles/
│   └── public/
├── backend/                       # NestJS 10 + TypeORM + PostgreSQL
│   ├── src/
│   │   ├── modules/                # auth, users, orders, cad, sku, manufacturing, repairs,
│   │   │                           # companies, customer-codes, catalog, import, messages,
│   │   │                           # notifications, email, email-replies, reports, search,
│   │   │                           # sla, spaces, todos, assistant,
│   │   │                           # public (website / Ring Builder intake, tracking, surveys)
│   │   ├── common/                 # guards, decorators, filters, interceptors (factory redaction)
│   │   ├── database/                # entities, migrations, seeds (synchronize: true)
│   ├── scripts/                    # one-off ts-node scripts (debug-order, seed-*, etc.)
│   ├── uploads/                    # local file storage (dev only — prod uses DO Spaces)
│   ├── wordpress-integration/       # website / Ring Builder → portal integration assets
│   └── RING_BUILDER_INTEGRATION.md  # website order API reference
├── infra/
│   └── rightclick-proxy/           # relay that lets the API reach RightClick from its allowed IP
├── docs/                           # architecture / deployment / user-guide notes (some stale)
└── .github/workflows/ci.yml        # test + build on push/PR (does not deploy)
```

---

## 🏗️ Technology Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 14, React 18, TypeScript, Tailwind CSS, Zustand |
| 3D / CAD preview | three.js + rhino3dm (STL / 3dm viewers), iJewel3D embedded viewer |
| Real-time | Socket.io (client + `@nestjs/websockets` on the API) |
| Backend | NestJS 10, TypeORM, PostgreSQL, `@nestjs/schedule` (cron jobs) |
| Auth | JWT via Passport (`passport-jwt`, `bcryptjs`), plus email OTP login — no third-party auth provider |
| File storage | DigitalOcean Spaces (S3-compatible, via `@aws-sdk/client-s3`) — the `spaces` module |
| Email | Nodemailer over Gmail (outgoing); Gmail inbox sync for customer replies (`email-replies`) |
| AI assistant | Anthropic Claude API (`assistant` module — "Dashboard Assistant" chat for staff and customers) |
| ERP | RightClick (read-only API lookups + CSV import files) — see [RightClick](#-rightclick-erp) |
| Docs / exports | `pdfkit` (PDFs, invoices), `xlsx` (import + Excel exports with images), `sharp` (images) |
| Error tracking | Sentry (`@sentry/node`, `@sentry/nextjs`) |
| E2E testing | Playwright (frontend) |

---

## 🏢 Roles (`UserRole` enum)

| Role | What they do |
|---|---|
| `ADMIN` | Everything, including settings, user management and admin repair tools |
| `SALES_REP` | Creates orders for their customers, talks to customers |
| `AUTHORIZER` | Reviews/authorizes orders, assigns factory + stone supplier, links RightClick orders, generates invoices |
| `CAD_DESIGNER` | Uploads CAD revisions |
| `FACTORY_MANAGER` | Sees only orders assigned to their factory (`assignedFactory`); moves them through manufacturing/shipping |
| `FACTORY_VIEWER` | Read-only counterpart to Factory Manager — same scoping and exports, no changes |
| `STONE_MANAGER` | Stone requests/allocation for orders assigned to their supplier |
| `CUSTOMER` | Customer portal: their own orders, CAD approvals, messages |

Factory roles get a redacted view of each order (pricing, customer and internal fields are stripped by `FactoryRedactionInterceptor`; CSV columns marked `factoryVisible: false` are dropped).

---

## 📋 Workflow (module map)

Customer request (sales rep, customer portal, intake form or website) → **Authorization** review → **CAD** design, revisions & customer approval → **SKU** generation → **VPO issued** → factory + stone supplier assigned (each emailed once) → **Manufacturing** (India) → production & QC → shipping to US → US setting/repair (**Repairs** module) → **Completed** → invoiced via **RightClick**.

Customers can follow an order via a tokenized public link (`/track/[token]`) without logging in.

### Notifications and emails

- **Factory "[New Order]" email** (with order PDF) — sent once per factory per order. `order.factoryAlertedFor` / `factoryAlertedAt` record that it went out, so reissuing a VPO or re-running Assign Supplier doesn't send it again. Cancelling the order or reverting it to CAD clears them.
- **Stone supplier alert** — sent when a stone supplier is assigned, including when the VPO is issued with one already set.
- **Recipients** — tagged `FACTORY_MANAGER` users plus `STANDING_FACTORY_RECIPIENTS` (in `orders.service.ts`).
- Kira DS orders (`ds-order.ts`) are flagged **IGI Needed** and get a 1-week manufacturing deadline. Factories can export them with **Export IGI Needed** on the Orders page.

### Scheduled jobs (all times America/New_York unless noted)

| When | Job | Where |
|---|---|---|
| Every 5 min | Pull customer email replies; auto-fill survey answers | `email-replies.service.ts` |
| Daily 9:00 AM | CAD approval-stall check-in survey (business day 5, reminder day 10) | `cad.service.ts` |
| Daily 10:00 AM | Auto-archive stalled CAD orders after 30 days | `orders.service.ts` |
| Daily 8:00 PM | **PO Assigned Summary** — each factory gets a CSV of orders first sent to it that day (by `factoryAlertedAt`) | `orders.service.ts` |
| Thursdays 9:00 AM | Monthly feedback digest (first Thursday) + feedback follow-ups | `orders.service.ts` |
| Mondays 8:00 AM (server time) | Weekly report PDF incl. sales summary | `reports.service.ts` |

---

## 🔌 Integrations

### Website / Ring Builder → portal

Orders from the Kira Jewels website come in through API-key-protected public endpoints (full reference: `backend/RING_BUILDER_INTEGRATION.md`):

| Endpoint | Key | Purpose |
|---|---|---|
| `POST /api/v1/public/ring-builder/orders` | `RING_BUILDER_API_KEY` | Ring Builder / Eternity Builder carts |
| `POST /api/v1/public/ring-builder/orders/:externalOrderId/cancel` | `RING_BUILDER_API_KEY` | Website cancels an order |
| `GET  /api/v1/public/ring-builder/orders/:externalOrderId` | `RING_BUILDER_API_KEY` | Website polls order status |
| `POST /api/v1/public/orders` | `WORDPRESS_API_KEY` | Plain web-form orders |

- **Files:** STL/3DM/images/PDFs are attached from any file-like field in the payload (URLs, relative paths resolved against `RING_BUILDER_FILE_BASE_URL`, or base64/data URLs). A file that can't be fetched is logged on the order as **Website File Not Attached**.
- **Webhook back to the website:** on every order change and CAD upload, the portal posts to `RING_BUILDER_WEBHOOK_URL` (signed with `RING_BUILDER_WEBHOOK_SECRET`). The payload includes the image and design-file URLs.
- **Special Web Orders:** get forced defaults (14K, lab-grown, F+VS+).

### 💼 RightClick (ERP)

The portal **never writes to RightClick**. Its create-order/invoice APIs post real General Ledger entries, so they are deliberately not called.

1. **Portal → RightClick (CSV, imported by hand).** Select orders on the Orders list and open the export menu:
   - **Right Click SKU** produces a "New SKU" import file. Company/location is `KJI-N`/`CUS-NAT` (natural) or `KJI-J`/`CUS` (lab-grown). The vendor number comes from `FACTORY_VENDOR_CODES`, so a new factory needs its code added there.
   - **RightClick Orders** produces a "New Order" import file (customer number, PO, SKU, quantity, quoted price).
   - Every order needs a RightClick **customer code** (`customer-codes` module) before a quoted price can be saved.
2. **RightClick → portal (read-only API).** On the order page, **Check in RightClick** previews a RightClick order number before it's linked. **Generate invoice** then reads that order's lines and customer from RightClick and builds a Kira invoice PDF, stored in Spaces.
3. **Network.** RightClick only accepts calls from the droplet `147.182.215.142`, so production calls go through `infra/rightclick-proxy` on that droplet (port 8799, shared secret). Calls are serialized and the session is cached for 3 hours, to stay under RightClick's 30 calls/min limit. Leave `RIGHTCLICK_PROXY_URL` unset locally to call the RightClick test environment directly.

### Other

- **iJewel3D** — 3D viewer embedded by PO number, for staff and for customers whose company has viewer access.
- **Dashboard Assistant** — Claude-powered chat (`ANTHROPIC_API_KEY`) for staff and customers; filters orders by status and CAD stage.

---

## 🏃 Local Development

The real project root is one directory deeper: `jewelflow-os/jewelflow-os/`.

**Backend** — PostgreSQL runs locally (Windows service `postgresql-x64-17`; no Redis required despite `REDIS_*` vars in `.env.example`). `nest build` is unreliable on this machine (exits 0 without emitting `dist`), so run via `ts-node` directly:

```powershell
cd backend
.\node_modules\.bin\ts-node -r tsconfig-paths/register src/main.ts
```

API on http://localhost:4000, Swagger docs at http://localhost:4000/api/docs.

**Frontend**:

```powershell
cd frontend
npm run dev
```

App on http://localhost:3000. `.env.local` → `NEXT_PUBLIC_API_URL=http://localhost:4000/api/v1`.

**Alternative — Docker**: `make dev-all` (or `docker-compose up --build`) brings up Postgres + API + web in containers. `Makefile` targets: `dev-db`, `dev-api`, `dev-web`, `test-api`, `seed`, `install`, `clean`.

### Backend environment variables

Copy `backend/.env.example` to `backend/.env`. Variables the code reads:

| Group | Variables |
|---|---|
| Core | `PORT`, `NODE_ENV`, `FRONTEND_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN` |
| Database | `DATABASE_URL` **or** `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USERNAME`, `DB_PASSWORD` |
| File storage | `DO_SPACES_KEY`, `DO_SPACES_SECRET`, `DO_SPACES_BUCKET`, `DO_SPACES_REGION`, `DO_SPACES_ENDPOINT`, `DO_SPACES_CDN_URL` |
| Email | `GMAIL_USER`, `GMAIL_APP_PASSWORD`, `OPS_ALERT_EMAIL`, `TEST_EMAIL_OVERRIDE` (dev: send every email here), `EMAIL_REPLY_SYNC` |
| Website | `RING_BUILDER_API_KEY`, `WORDPRESS_API_KEY`, `RING_BUILDER_WEBHOOK_URL`, `RING_BUILDER_WEBHOOK_SECRET`, `RING_BUILDER_FILE_BASE_URL` |
| RightClick | `RIGHTCLICK_BASE_URL`, `RIGHTCLICK_SERIAL`, `RIGHTCLICK_API_KEY`, `RIGHTCLICK_API_PASSWORD`, `RIGHTCLICK_PROXY_URL`, `RIGHTCLICK_PROXY_SECRET` |
| Other | `ANTHROPIC_API_KEY`, `SENTRY_DSN`, `SEED_*_PASSWORD` |

Never commit `.env` — production values live in the DigitalOcean App Platform settings.

### Seed accounts (local/dev only)

Created on first boot if missing. Passwords can be overridden with `SEED_<ROLE>_PASSWORD`.

| Role | Email | Default password |
|---|---|---|
| Admin | admin@kirajewels.one | KiRa@Admin#2025! |
| Sales Rep | sales@kirajewels.one | KiRa@Sales#2025! |
| Authorizer | authorizer@kirajewels.one | KiRa@Auth#2025! |
| CAD Designer | cad@kirajewels.one | KiRa@CadDesign#2025! |
| Factory Manager | factory@kirajewels.one | KiRa@Factory#2025! |
| Stone Manager | stone@kirajewels.one | KiRa@Stone#2025! |
| Customer | customer@example.com | KiRa@Customer#2025! |

> `synchronize: true` (also in production) means new entity columns are created when the backend boots. If a newly added field 500s with "column does not exist", restart the backend first.

---

## 🚀 Deployment

Production runs on **DigitalOcean App Platform**, not AWS (`docs/deployment/AWS_SETUP.md`, `docker-compose.prod.yml` and `nginx/*.conf` are stale leftovers). Both the API and frontend **auto-deploy on push to `main` of the `kirajewels` remote** (`CustomDashboard/CustomJewelry`). Pushing to `origin` (`usajerry2004-glitch/customjewelry`) does not deploy. Check the app's Activity tab in DO to confirm a deploy.

- Frontend: `dashboard.<domain>` (CNAME → DO app)
- Backend API: `dashboardapi.<domain>` (CNAME → DO app)
- RightClick relay: separate Node process on the website droplet — see `infra/rightclick-proxy/README.md`

There is no staging environment; pushes go straight to production.

GitHub Actions (`.github/workflows/ci.yml`) only runs backend tests and a frontend build on push/PR — it does not deploy.

---

## 📄 License

Proprietary — © 2026 Kira Custom Jewelry. All rights reserved.
