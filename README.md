# INNOVESTA — Clothing & Apparel E-Commerce Web Application

Full-stack, mobile-friendly, **Render-deployable** clothing e-commerce platform built with **HTML, Tailwind CSS, Vanilla JS, Node.js (Express), and SQLite (WAL mode)**.

## Highlights

- **Brand & Theme:** Light theme by default with a zero-flash **Light / Dark toggle** persisted in `localStorage`.
- **Responsive UI/UX & Animations:** Glassmorphic sticky navigation, scroll-reveal choreography, live promo marquee, hover quick-add garment cards, toast notifications, and skeleton loaders.
- **Users & Auth:**
  - Customer Registration/Login (`name`, `email`, `contact_no` strictly 10 digits, `address`, `password` hashed with **SHA1**).
  - Default Admin Account: **`admin@gmail.com`** / **`Admin@123`** (seeded automatically on first run).
- **Seeded Clothing Catalog (4 Categories, 8 Garments):**
  - *Outerwear & Jackets:* Structured Linen Blazer, Urban Utility Bomber Jacket
  - *Shirts & Tops:* Oxford Relaxed Overshirt, Heavyweight Cotton Essential Tee
  - *Bottoms & Denim:* Pleated Wide-Leg Trousers, Selvedge Tapered Denim Jeans
  - *Knitwear & Essentials:* Merino Ribbed Crewneck Sweater, Loopback Minimalist Hoodie
- **Admin Control Center (`/admin`):**
  1. Dashboard KPIs & revenue overview
  2. Add / Edit / Delete **Categories**
  3. Add / Edit / Delete **Items & Prices** (with stock, MRP compare price, badges, images, featured toggle)
  4. Add / Toggle / Delete **Discounts** (`INNOVESTA10`, `STYLE500`, `DROP15` pre-seeded)
  5. **View Orders** & update statuses (`Pending` → `Confirmed` → `Shipped` → `Delivered` / `Cancelled`)
  6. **Place Orders** directly from admin on behalf of registered customers or walk-in clients
  7. Registered customer directory
- **Technical Apparel & Tech Blogs (`/blogs`, `/blog/:slug`):**
  1. *Fabric GSM, Weave Density & Drape: The Engineering Behind Premium Cotton*
  2. *Breathable Membranes vs. DWR Shells: How Weatherproof Jackets Actually Work*
  3. *Inside SQLite WAL Mode: How Lightweight Databases Power Modern Fashion Stores*
- **Technical SEO Built-In:**
  - Meta Title, Meta Description, Meta Keywords, Canonical URLs, Open Graph, and Twitter Cards on every page
  - Server-side meta + JSON-LD (`Product`, `BlogPosting`, `ClothingStore`) injection on `/product/:slug` and `/blog/:slug`
  - Dynamic `/robots.txt` and `/sitemap.xml`

## Local Setup

```bash
cd dazzle-clube
npm install
npm start
```

Open `http://localhost:3000` (Storefront) and `http://localhost:3000/admin` (Admin Dashboard).

## Deploy on Render

Includes a ready-to-use `render.yaml` Blueprint.

1. Push the folder to a GitHub repository.
2. On [Render](https://render.com), click **New + → Blueprint** and connect the repository:
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/api/health`
3. Set environment variables:
   - `NODE_ENV=production`
   - `SESSION_SECRET` (auto-generated or strong random string)
   - `SITE_URL=https://your-service-name.onrender.com`
   - `DB_PATH=./data/innovesta.sqlite` (attach a Render Persistent Disk and set e.g. `/var/data/innovesta.sqlite` for durable storage across redeploys).

## Security Note

Per specification, passwords are stored using **SHA1**. For a live production store with real customer accounts, upgrading to `bcrypt` or `argon2` with per-user salts is strongly recommended.
