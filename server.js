const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');

const { initDB, run, get, all, DB_PATH } = require('./db');
const {
  hashPasswordSHA1,
  timingSafeHexEqual,
  signToken,
  verifyToken,
  getTokenFromRequest,
  setSessionCookie,
  clearSessionCookie
} = require('./lib/auth');
const {
  cleanString,
  isValidEmail,
  sanitizeContact,
  isValidContact10,
  slugify,
  escapeXml
} = require('./lib/validation');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;

app.set('trust proxy', 1);

app.use(compression());
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.tailwindcss.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'https:', 'http:'],
        connectSrc: ["'self'"],
        scriptSrcAttr: ["'unsafe-inline'"],
        upgradeInsecureRequests: null
      }
    },
    crossOriginEmbedderPolicy: false
  })
);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));

const PUBLIC_DIR = path.join(__dirname, 'public');

// Helper: derive canonical base URL
function getBaseUrl(req) {
  if (process.env.SITE_URL) {
    return process.env.SITE_URL.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  return `${proto}://${req.get('host')}`;
}

// Auth middleware
async function attachUser(req, res, next) {
  try {
    const token = getTokenFromRequest(req);
    if (!token) {
      req.user = null;
      return next();
    }
    const payload = verifyToken(token);
    if (!payload || !payload.uid) {
      req.user = null;
      return next();
    }
    const user = await get(
      'SELECT id, name, email, contact_no, address, role, created_at FROM users WHERE id = ?',
      [payload.uid]
    );
    req.user = user || null;
    next();
  } catch (err) {
    req.user = null;
    next();
  }
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Admin sign-in required.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

app.use(attachUser);

// Helper: evaluate discount code
async function evaluateDiscount(codeRaw, subtotal) {
  const code = cleanString(codeRaw, 40).toUpperCase();
  if (!code) return { valid: false, error: 'Please enter a discount code.' };
  const discount = await get('SELECT * FROM discounts WHERE UPPER(code) = ?', [code]);
  if (!discount || !discount.active) {
    return { valid: false, error: 'Discount code is invalid or inactive.' };
  }
  if (discount.expires_at) {
    const today = new Date().toISOString().slice(0, 10);
    if (discount.expires_at < today) {
      return { valid: false, error: 'This discount code has expired.' };
    }
  }
  if (subtotal < Number(discount.min_order || 0)) {
    return {
      valid: false,
      error: `Minimum order of ₹${Number(discount.min_order).toLocaleString('en-IN')} required for ${discount.code}.`
    };
  }
  let amount = 0;
  if (discount.type === 'percent') {
    amount = (subtotal * Number(discount.value)) / 100;
    if (discount.max_discount != null && amount > Number(discount.max_discount)) {
      amount = Number(discount.max_discount);
    }
  } else {
    amount = Number(discount.value);
  }
  amount = Math.min(Math.round(amount * 100) / 100, subtotal);
  return {
    valid: true,
    discount: {
      id: discount.id,
      code: discount.code,
      description: discount.description,
      type: discount.type,
      value: discount.value,
      min_order: discount.min_order,
      max_discount: discount.max_discount
    },
    discount_amount: amount,
    total: Math.max(0, Math.round((subtotal - amount) * 100) / 100)
  };
}

// Helper: generate order number
function generateOrderNumber() {
  const year = new Date().getFullYear();
  const suffix = crypto.randomInt(10000, 99999);
  return `INV-${year}-${suffix}`;
}

// Helper: attach order items
async function hydrateOrders(orders) {
  if (!orders.length) return [];
  const ids = orders.map((o) => o.id);
  const placeholders = ids.map(() => '?').join(',');
  const items = await all(
    `SELECT * FROM order_items WHERE order_id IN (${placeholders}) ORDER BY id ASC`,
    ids
  );
  const byOrder = {};
  for (const item of items) {
    if (!byOrder[item.order_id]) byOrder[item.order_id] = [];
    byOrder[item.order_id].push(item);
  }
  return orders.map((o) => ({ ...o, items: byOrder[o.id] || [] }));
}

// ==================== HEALTH & SEO ====================
app.get('/api/health', async (req, res) => {
  try {
    await get('SELECT 1 AS ok');
    res.json({ status: 'ok', service: 'innovesta', db: 'connected', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ status: 'error', db: 'disconnected' });
  }
});

app.get('/robots.txt', (req, res) => {
  const baseUrl = getBaseUrl(req);
  res.type('text/plain').send(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /admin',
      'Disallow: /api/admin',
      'Disallow: /api/auth',
      'Disallow: /api/orders',
      `Sitemap: ${baseUrl}/sitemap.xml`
    ].join('\n')
  );
});

app.get('/sitemap.xml', async (req, res) => {
  try {
    const baseUrl = getBaseUrl(req);
    const today = new Date().toISOString().slice(0, 10);
    const [products, blogs] = await Promise.all([
      all('SELECT slug, created_at FROM products ORDER BY id DESC'),
      all('SELECT slug, published_at FROM blogs ORDER BY published_at DESC')
    ]);

    const staticUrls = [
      { loc: '/', changefreq: 'daily', priority: '1.0', lastmod: today },
      { loc: '/shop', changefreq: 'daily', priority: '0.9', lastmod: today },
      { loc: '/blogs', changefreq: 'weekly', priority: '0.9', lastmod: today },
      { loc: '/about', changefreq: 'monthly', priority: '0.7', lastmod: today },
      { loc: '/privacy', changefreq: 'yearly', priority: '0.4', lastmod: today }
    ];

    const productUrls = products.map((p) => ({
      loc: `/product/${p.slug}`,
      changefreq: 'weekly',
      priority: '0.8',
      lastmod: (p.created_at || today).slice(0, 10)
    }));

    const blogUrls = blogs.map((b) => ({
      loc: `/blog/${b.slug}`,
      changefreq: 'monthly',
      priority: '0.85',
      lastmod: (b.published_at || today).slice(0, 10)
    }));

    const allUrls = [...staticUrls, ...productUrls, ...blogUrls];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${allUrls
  .map(
    (u) => `  <url>
    <loc>${escapeXml(baseUrl + u.loc)}</loc>
    <lastmod>${escapeXml(u.lastmod)}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>`;
    res.type('application/xml').send(xml);
  } catch (err) {
    console.error('Sitemap error:', err);
    res.status(500).type('text/plain').send('Error generating sitemap');
  }
});

// ==================== AUTH API ====================
app.post('/api/auth/register', async (req, res) => {
  try {
    const name = cleanString(req.body.name, 100);
    const email = cleanString(req.body.email, 160).toLowerCase();
    const contactNo = sanitizeContact(req.body.contact_no);
    const address = cleanString(req.body.address, 400);
    const password = String(req.body.password || '');

    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Please enter your full name (at least 2 characters).' });
    }
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (!isValidContact10(contactNo)) {
      return res.status(400).json({ error: 'Contact number must be exactly 10 digits.' });
    }
    if (!address || address.length < 6) {
      return res.status(400).json({ error: 'Please enter a complete delivery address.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const existing = await get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = hashPasswordSHA1(password);
    const result = await run(
      `INSERT INTO users (name, email, contact_no, address, password_hash, role)
       VALUES (?, ?, ?, ?, ?, 'user')`,
      [name, email, contactNo, address, passwordHash]
    );

    const user = await get(
      'SELECT id, name, email, contact_no, address, role, created_at FROM users WHERE id = ?',
      [result.lastID]
    );
    const token = signToken({ uid: user.id, role: user.role });
    setSessionCookie(res, token);
    res.status(201).json({ user, token });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Unable to create account right now.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = cleanString(req.body.email, 160).toLowerCase();
    const password = String(req.body.password || '');

    if (!isValidEmail(email) || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const record = await get('SELECT * FROM users WHERE email = ?', [email]);
    if (!record) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const incomingHash = hashPasswordSHA1(password);
    if (!timingSafeHexEqual(incomingHash, record.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = {
      id: record.id,
      name: record.name,
      email: record.email,
      contact_no: record.contact_no,
      address: record.address,
      role: record.role,
      created_at: record.created_at
    };
    const token = signToken({ uid: user.id, role: user.role });
    setSessionCookie(res, token);
    res.json({ user, token });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  res.json({ user: req.user || null });
});

app.put('/api/auth/profile', requireAuth, async (req, res) => {
  try {
    const name = cleanString(req.body.name, 100);
    const contactNo = sanitizeContact(req.body.contact_no);
    const address = cleanString(req.body.address, 400);

    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Please enter a valid name.' });
    }
    if (!isValidContact10(contactNo)) {
      return res.status(400).json({ error: 'Contact number must be exactly 10 digits.' });
    }
    if (!address || address.length < 6) {
      return res.status(400).json({ error: 'Please enter a valid delivery address.' });
    }

    await run(
      'UPDATE users SET name = ?, contact_no = ?, address = ? WHERE id = ?',
      [name, contactNo, address, req.user.id]
    );
    const user = await get(
      'SELECT id, name, email, contact_no, address, role, created_at FROM users WHERE id = ?',
      [req.user.id]
    );
    res.json({ user });
  } catch (err) {
    console.error('Profile update error:', err);
    res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// ==================== PUBLIC CATALOG & BLOGS API ====================
app.get('/api/categories', async (req, res) => {
  try {
    const rows = await all(`
      SELECT c.*, COUNT(p.id) AS product_count
      FROM categories c
      LEFT JOIN products p ON p.category_id = c.id
      GROUP BY c.id
      ORDER BY c.name ASC
    `);
    res.json({ categories: rows });
  } catch (err) {
    console.error('Categories error:', err);
    res.status(500).json({ error: 'Failed to load categories.' });
  }
});

app.get('/api/products', async (req, res) => {
  try {
    const category = cleanString(req.query.category, 80);
    const q = cleanString(req.query.q, 120);
    const featured = req.query.featured === '1' || req.query.featured === 'true';
    const sort = cleanString(req.query.sort, 30);

    const where = [];
    const params = [];

    if (category && category !== 'all') {
      where.push('c.slug = ?');
      params.push(category);
    }
    if (featured) {
      where.push('p.featured = 1');
    }
    if (q) {
      where.push('(p.name LIKE ? OR p.short_desc LIKE ? OR p.description LIKE ? OR c.name LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }

    let orderBy = 'p.featured DESC, p.id DESC';
    if (sort === 'price_asc') orderBy = 'p.price ASC';
    else if (sort === 'price_desc') orderBy = 'p.price DESC';
    else if (sort === 'name') orderBy = 'p.name ASC';
    else if (sort === 'newest') orderBy = 'p.id DESC';

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await all(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug
       FROM products p
       JOIN categories c ON c.id = p.category_id
       ${whereSql}
       ORDER BY ${orderBy}`,
      params
    );
    res.json({ products: rows });
  } catch (err) {
    console.error('Products error:', err);
    res.status(500).json({ error: 'Failed to load products.' });
  }
});

app.get('/api/products/:slug', async (req, res) => {
  try {
    const slug = cleanString(req.params.slug, 160);
    const product = await get(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug
       FROM products p
       JOIN categories c ON c.id = p.category_id
       WHERE p.slug = ?`,
      [slug]
    );
    if (!product) return res.status(404).json({ error: 'Product not found.' });

    const related = await all(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug
       FROM products p
       JOIN categories c ON c.id = p.category_id
       WHERE p.category_id = ? AND p.id != ?
       LIMIT 4`,
      [product.category_id, product.id]
    );
    res.json({ product, related });
  } catch (err) {
    console.error('Product detail error:', err);
    res.status(500).json({ error: 'Failed to load product.' });
  }
});

app.get('/api/discounts/public', async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const rows = await all(
      `SELECT id, code, description, type, value, min_order, max_discount, expires_at
       FROM discounts
       WHERE active = 1 AND (expires_at IS NULL OR expires_at = '' OR expires_at >= ?)
       ORDER BY min_order ASC`,
      [today]
    );
    res.json({ discounts: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load discounts.' });
  }
});

app.post('/api/discounts/validate', async (req, res) => {
  try {
    const subtotal = Math.max(0, Number(req.body.subtotal) || 0);
    const result = await evaluateDiscount(req.body.code, subtotal);
    if (!result.valid) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to validate discount code.' });
  }
});

app.get('/api/blogs', async (req, res) => {
  try {
    const rows = await all('SELECT * FROM blogs ORDER BY published_at DESC, id DESC');
    res.json({ blogs: rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load blogs.' });
  }
});

app.get('/api/blogs/:slug', async (req, res) => {
  try {
    const blog = await get('SELECT * FROM blogs WHERE slug = ?', [cleanString(req.params.slug, 200)]);
    if (!blog) return res.status(404).json({ error: 'Blog post not found.' });
    const more = await all('SELECT id, slug, title, excerpt, cover_image, category, read_time, published_at FROM blogs WHERE id != ? ORDER BY published_at DESC LIMIT 2', [blog.id]);
    res.json({ blog, more });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load blog post.' });
  }
});

app.post('/api/newsletter', async (req, res) => {
  try {
    const email = cleanString(req.body.email, 160).toLowerCase();
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    await run('INSERT OR IGNORE INTO newsletter_subscribers (email) VALUES (?)', [email]);
    res.status(201).json({ ok: true, message: 'Welcome to INNOVESTA insider drops!' });
  } catch (err) {
    res.status(500).json({ error: 'Unable to subscribe right now.' });
  }
});

// ==================== CUSTOMER ORDERS API ====================
app.post('/api/orders', requireAuth, async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    if (!rawItems.length) {
      return res.status(400).json({ error: 'Your cart is empty.' });
    }

    const customerName = cleanString(req.body.customer_name || req.user.name, 100);
    const customerEmail = cleanString(req.body.customer_email || req.user.email, 160).toLowerCase();
    const customerContact = sanitizeContact(req.body.customer_contact || req.user.contact_no);
    const shippingAddress = cleanString(req.body.shipping_address || req.user.address, 400);
    const paymentMethod = cleanString(req.body.payment_method || 'Cash on Delivery', 50);
    const notes = cleanString(req.body.notes, 300);
    const discountCodeInput = cleanString(req.body.discount_code, 40);

    if (!customerName || !isValidEmail(customerEmail) || !isValidContact10(customerContact) || !shippingAddress) {
      return res.status(400).json({ error: 'Please provide valid name, email, 10-digit contact number, and shipping address.' });
    }

    // Recompute prices strictly from SQLite
    const lineItems = [];
    let subtotal = 0;

    for (const entry of rawItems) {
      const productId = parseInt(entry.product_id, 10);
      const qty = Math.max(1, Math.min(99, parseInt(entry.quantity, 10) || 1));
      const product = await get('SELECT id, name, price, stock FROM products WHERE id = ?', [productId]);
      if (!product) {
        return res.status(400).json({ error: 'One or more products in your cart are no longer available.' });
      }
      if (product.stock < qty) {
        return res.status(400).json({ error: `Only ${product.stock} unit(s) left for ${product.name}.` });
      }
      const lineTotal = Math.round(product.price * qty * 100) / 100;
      subtotal += lineTotal;
      lineItems.push({
        product_id: product.id,
        product_name: product.name,
        unit_price: product.price,
        quantity: qty,
        line_total: lineTotal
      });
    }

    let discountCode = null;
    let discountAmount = 0;
    if (discountCodeInput) {
      const disc = await evaluateDiscount(discountCodeInput, subtotal);
      if (!disc.valid) {
        return res.status(400).json({ error: disc.error });
      }
      discountCode = disc.discount.code;
      discountAmount = disc.discount_amount;
    }

    const total = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
    const orderNumber = generateOrderNumber();

    await run('BEGIN TRANSACTION');
    try {
      const orderRes = await run(
        `INSERT INTO orders (order_number, user_id, customer_name, customer_email, customer_contact, shipping_address, subtotal, discount_code, discount_amount, total, status, payment_method, placed_by_admin, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, 0, ?)`,
        [
          orderNumber, req.user.id, customerName, customerEmail, customerContact,
          shippingAddress, subtotal, discountCode, discountAmount, total,
          paymentMethod, notes
        ]
      );

      for (const li of lineItems) {
        await run(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [orderRes.lastID, li.product_id, li.product_name, li.unit_price, li.quantity, li.line_total]
        );
        await run('UPDATE products SET stock = stock - ? WHERE id = ?', [li.quantity, li.product_id]);
      }
      await run('COMMIT');

      const created = await get('SELECT * FROM orders WHERE id = ?', [orderRes.lastID]);
      const [hydrated] = await hydrateOrders([created]);
      res.status(201).json({ order: hydrated });
    } catch (txErr) {
      await run('ROLLBACK');
      throw txErr;
    }
  } catch (err) {
    console.error('Create order error:', err);
    res.status(500).json({ error: 'Failed to place order.' });
  }
});

app.get('/api/orders/mine', requireAuth, async (req, res) => {
  try {
    const orders = await all(
      'SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC',
      [req.user.id]
    );
    res.json({ orders: await hydrateOrders(orders) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load orders.' });
  }
});

// ==================== ADMIN API ====================
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    const [revRow, ordCount, pendingCount, prodCount, catCount, userCount, discCount, recentOrders] = await Promise.all([
      get("SELECT COALESCE(SUM(total), 0) AS revenue FROM orders WHERE status != 'Cancelled'"),
      get('SELECT COUNT(*) AS cnt FROM orders'),
      get("SELECT COUNT(*) AS cnt FROM orders WHERE status = 'Pending'"),
      get('SELECT COUNT(*) AS cnt FROM products'),
      get('SELECT COUNT(*) AS cnt FROM categories'),
      get("SELECT COUNT(*) AS cnt FROM users WHERE role = 'user'"),
      get('SELECT COUNT(*) AS cnt FROM discounts WHERE active = 1'),
      all('SELECT * FROM orders ORDER BY id DESC LIMIT 6')
    ]);
    res.json({
      stats: {
        revenue: revRow.revenue,
        orders: ordCount.cnt,
        pending_orders: pendingCount.cnt,
        products: prodCount.cnt,
        categories: catCount.cnt,
        users: userCount.cnt,
        active_discounts: discCount.cnt
      },
      recent_orders: await hydrateOrders(recentOrders)
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load dashboard stats.' });
  }
});

// Admin Categories CRUD
app.get('/api/admin/categories', requireAdmin, async (req, res) => {
  const rows = await all(`
    SELECT c.*, COUNT(p.id) AS product_count
    FROM categories c
    LEFT JOIN products p ON p.category_id = c.id
    GROUP BY c.id
    ORDER BY c.id DESC
  `);
  res.json({ categories: rows });
});

app.post('/api/admin/categories', requireAdmin, async (req, res) => {
  try {
    const name = cleanString(req.body.name, 80);
    const description = cleanString(req.body.description, 300);
    const imageUrl = cleanString(req.body.image_url, 400) || '/images/prod-blazer.svg';
    if (!name) return res.status(400).json({ error: 'Category name is required.' });
    const slug = slugify(req.body.slug || name);
    const r = await run(
      'INSERT INTO categories (name, slug, description, image_url) VALUES (?, ?, ?, ?)',
      [name, slug, description, imageUrl]
    );
    const category = await get('SELECT * FROM categories WHERE id = ?', [r.lastID]);
    res.status(201).json({ category });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'A category with that name or slug already exists.' });
    }
    res.status(500).json({ error: 'Failed to add category.' });
  }
});

app.put('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = cleanString(req.body.name, 80);
    const description = cleanString(req.body.description, 300);
    const imageUrl = cleanString(req.body.image_url, 400);
    if (!name) return res.status(400).json({ error: 'Category name is required.' });
    const slug = slugify(req.body.slug || name);
    await run(
      'UPDATE categories SET name = ?, slug = ?, description = ?, image_url = ? WHERE id = ?',
      [name, slug, description, imageUrl, id]
    );
    const category = await get('SELECT * FROM categories WHERE id = ?', [id]);
    res.json({ category });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update category.' });
  }
});

app.delete('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const count = await get('SELECT COUNT(*) AS cnt FROM products WHERE category_id = ?', [id]);
    if (count.cnt > 0) {
      return res.status(400).json({ error: `Cannot delete category with ${count.cnt} linked product(s). Reassign or remove those items first.` });
    }
    await run('DELETE FROM categories WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete category.' });
  }
});

// Admin Products CRUD
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  const rows = await all(`
    SELECT p.*, c.name AS category_name
    FROM products p
    JOIN categories c ON c.id = p.category_id
    ORDER BY p.id DESC
  `);
  res.json({ products: rows });
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const categoryId = parseInt(req.body.category_id, 10);
    const name = cleanString(req.body.name, 140);
    const shortDesc = cleanString(req.body.short_desc, 260);
    const description = cleanString(req.body.description, 2000) || shortDesc;
    const price = Number(req.body.price);
    const comparePrice = req.body.compare_price !== '' && req.body.compare_price != null ? Number(req.body.compare_price) : null;
    const stock = Math.max(0, parseInt(req.body.stock, 10) || 0);
    const imageUrl = cleanString(req.body.image_url, 400) || '/images/prod-blazer.svg';
    const badge = cleanString(req.body.badge, 30);
    const featured = req.body.featured ? 1 : 0;

    if (!categoryId || !name || isNaN(price) || price <= 0) {
      return res.status(400).json({ error: 'Category, product name, and positive price are required.' });
    }

    let slug = slugify(req.body.slug || name);
    const dup = await get('SELECT id FROM products WHERE slug = ?', [slug]);
    if (dup) slug = `${slug}-${Date.now().toString().slice(-4)}`;

    const r = await run(
      `INSERT INTO products (category_id, name, slug, short_desc, description, price, compare_price, stock, image_url, badge, featured)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [categoryId, name, slug, shortDesc, description, price, comparePrice, stock, imageUrl, badge, featured]
    );
    const product = await get(
      'SELECT p.*, c.name AS category_name FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [r.lastID]
    );
    res.status(201).json({ product });
  } catch (err) {
    console.error('Add product error:', err);
    res.status(500).json({ error: 'Failed to add product.' });
  }
});

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const categoryId = parseInt(req.body.category_id, 10);
    const name = cleanString(req.body.name, 140);
    const shortDesc = cleanString(req.body.short_desc, 260);
    const description = cleanString(req.body.description, 2000) || shortDesc;
    const price = Number(req.body.price);
    const comparePrice = req.body.compare_price !== '' && req.body.compare_price != null ? Number(req.body.compare_price) : null;
    const stock = Math.max(0, parseInt(req.body.stock, 10) || 0);
    const imageUrl = cleanString(req.body.image_url, 400);
    const badge = cleanString(req.body.badge, 30);
    const featured = req.body.featured ? 1 : 0;

    if (!categoryId || !name || isNaN(price) || price <= 0) {
      return res.status(400).json({ error: 'Category, product name, and positive price are required.' });
    }

    await run(
      `UPDATE products SET category_id = ?, name = ?, short_desc = ?, description = ?, price = ?, compare_price = ?, stock = ?, image_url = ?, badge = ?, featured = ?
       WHERE id = ?`,
      [categoryId, name, shortDesc, description, price, comparePrice, stock, imageUrl, badge, featured, id]
    );
    const product = await get(
      'SELECT p.*, c.name AS category_name FROM products p JOIN categories c ON c.id = p.category_id WHERE p.id = ?',
      [id]
    );
    res.json({ product });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update product.' });
  }
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    await run('DELETE FROM products WHERE id = ?', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete product.' });
  }
});

// Admin Discounts CRUD
app.get('/api/admin/discounts', requireAdmin, async (req, res) => {
  const rows = await all('SELECT * FROM discounts ORDER BY id DESC');
  res.json({ discounts: rows });
});

app.post('/api/admin/discounts', requireAdmin, async (req, res) => {
  try {
    const code = cleanString(req.body.code, 40).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const description = cleanString(req.body.description, 200);
    const type = req.body.type === 'flat' ? 'flat' : 'percent';
    const value = Number(req.body.value);
    const minOrder = Math.max(0, Number(req.body.min_order) || 0);
    const maxDiscount = req.body.max_discount !== '' && req.body.max_discount != null ? Number(req.body.max_discount) : null;
    const active = req.body.active === false || req.body.active === 0 ? 0 : 1;
    const expiresAt = cleanString(req.body.expires_at, 20) || null;

    if (!code || isNaN(value) || value <= 0) {
      return res.status(400).json({ error: 'Discount code and positive value are required.' });
    }
    if (type === 'percent' && value > 90) {
      return res.status(400).json({ error: 'Percentage discount cannot exceed 90%.' });
    }

    const r = await run(
      `INSERT INTO discounts (code, description, type, value, min_order, max_discount, active, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [code, description, type, value, minOrder, maxDiscount, active, expiresAt]
    );
    const discount = await get('SELECT * FROM discounts WHERE id = ?', [r.lastID]);
    res.status(201).json({ discount });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'Discount code already exists.' });
    }
    res.status(500).json({ error: 'Failed to create discount.' });
  }
});

app.put('/api/admin/discounts/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const active = req.body.active ? 1 : 0;
    const description = cleanString(req.body.description, 200);
    const type = req.body.type === 'flat' ? 'flat' : 'percent';
    const value = Number(req.body.value);
    const minOrder = Math.max(0, Number(req.body.min_order) || 0);
    const maxDiscount = req.body.max_discount !== '' && req.body.max_discount != null ? Number(req.body.max_discount) : null;
    const expiresAt = cleanString(req.body.expires_at, 20) || null;

    await run(
      `UPDATE discounts SET description = ?, type = ?, value = ?, min_order = ?, max_discount = ?, active = ?, expires_at = ?
       WHERE id = ?`,
      [description, type, value, minOrder, maxDiscount, active, expiresAt, id]
    );
    const discount = await get('SELECT * FROM discounts WHERE id = ?', [id]);
    res.json({ discount });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update discount.' });
  }
});

app.delete('/api/admin/discounts/:id', requireAdmin, async (req, res) => {
  try {
    await run('DELETE FROM discounts WHERE id = ?', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete discount.' });
  }
});

// Admin Orders View, Status Update & Place Order on behalf of customer
app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const status = cleanString(req.query.status, 30);
    let orders;
    if (status && status !== 'all') {
      orders = await all('SELECT * FROM orders WHERE status = ? ORDER BY id DESC', [status]);
    } else {
      orders = await all('SELECT * FROM orders ORDER BY id DESC');
    }
    res.json({ orders: await hydrateOrders(orders) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load orders.' });
  }
});

app.patch('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const allowed = ['Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'];
    const status = cleanString(req.body.status, 30);
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: 'Invalid order status.' });
    }
    await run('UPDATE orders SET status = ? WHERE id = ?', [status, id]);
    const updated = await get('SELECT * FROM orders WHERE id = ?', [id]);
    const [hydrated] = await hydrateOrders([updated]);
    res.json({ order: hydrated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update order status.' });
  }
});

app.post('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    if (!rawItems.length) {
      return res.status(400).json({ error: 'Select at least one product item.' });
    }

    let userId = req.body.user_id ? parseInt(req.body.user_id, 10) : null;
    let customerName = cleanString(req.body.customer_name, 100);
    let customerEmail = cleanString(req.body.customer_email, 160).toLowerCase();
    let customerContact = sanitizeContact(req.body.customer_contact);
    let shippingAddress = cleanString(req.body.shipping_address, 400);

    if (userId) {
      const u = await get('SELECT id, name, email, contact_no, address FROM users WHERE id = ?', [userId]);
      if (u) {
        customerName = customerName || u.name;
        customerEmail = customerEmail || u.email;
        customerContact = customerContact || u.contact_no;
        shippingAddress = shippingAddress || u.address;
      } else {
        userId = null;
      }
    }

    if (!customerName || !isValidEmail(customerEmail) || !isValidContact10(customerContact) || !shippingAddress) {
      return res.status(400).json({ error: 'Customer name, valid email, 10-digit contact, and address are required.' });
    }

    const paymentMethod = cleanString(req.body.payment_method || 'Cash on Delivery', 50);
    const statusAllowed = ['Pending', 'Confirmed', 'Shipped', 'Delivered'];
    const initialStatus = statusAllowed.includes(req.body.status) ? req.body.status : 'Confirmed';
    const notes = cleanString(req.body.notes, 300);
    const discountCodeInput = cleanString(req.body.discount_code, 40);

    const lineItems = [];
    let subtotal = 0;

    for (const entry of rawItems) {
      const productId = parseInt(entry.product_id, 10);
      const qty = Math.max(1, Math.min(99, parseInt(entry.quantity, 10) || 1));
      const product = await get('SELECT id, name, price, stock FROM products WHERE id = ?', [productId]);
      if (!product) return res.status(400).json({ error: 'Invalid product selected.' });
      if (product.stock < qty) {
        return res.status(400).json({ error: `Insufficient stock for ${product.name} (${product.stock} available).` });
      }
      const lineTotal = Math.round(product.price * qty * 100) / 100;
      subtotal += lineTotal;
      lineItems.push({
        product_id: product.id,
        product_name: product.name,
        unit_price: product.price,
        quantity: qty,
        line_total: lineTotal
      });
    }

    let discountCode = null;
    let discountAmount = 0;
    if (discountCodeInput) {
      const disc = await evaluateDiscount(discountCodeInput, subtotal);
      if (!disc.valid) return res.status(400).json({ error: disc.error });
      discountCode = disc.discount.code;
      discountAmount = disc.discount_amount;
    }

    const total = Math.max(0, Math.round((subtotal - discountAmount) * 100) / 100);
    const orderNumber = generateOrderNumber();

    await run('BEGIN TRANSACTION');
    try {
      const orderRes = await run(
        `INSERT INTO orders (order_number, user_id, customer_name, customer_email, customer_contact, shipping_address, subtotal, discount_code, discount_amount, total, status, payment_method, placed_by_admin, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          orderNumber, userId, customerName, customerEmail, customerContact,
          shippingAddress, subtotal, discountCode, discountAmount, total,
          initialStatus, paymentMethod, notes
        ]
      );

      for (const li of lineItems) {
        await run(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [orderRes.lastID, li.product_id, li.product_name, li.unit_price, li.quantity, li.line_total]
        );
        await run('UPDATE products SET stock = stock - ? WHERE id = ?', [li.quantity, li.product_id]);
      }
      await run('COMMIT');

      const created = await get('SELECT * FROM orders WHERE id = ?', [orderRes.lastID]);
      const [hydrated] = await hydrateOrders([created]);
      res.status(201).json({ order: hydrated });
    } catch (txErr) {
      await run('ROLLBACK');
      throw txErr;
    }
  } catch (err) {
    console.error('Admin place order error:', err);
    res.status(500).json({ error: 'Failed to place admin order.' });
  }
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  const rows = await all(
    'SELECT id, name, email, contact_no, address, role, created_at FROM users ORDER BY id DESC'
  );
  res.json({ users: rows });
});

app.get('/api/admin/blogs', requireAdmin, async (req, res) => {
  const rows = await all('SELECT * FROM blogs ORDER BY published_at DESC, id DESC');
  res.json({ blogs: rows });
});

// ==================== STATIC & SEO-INJECTED PAGE ROUTES ====================
app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: '1h' }));

function sendHtml(res, filename) {
  res.sendFile(path.join(PUBLIC_DIR, filename));
}

function injectMeta(templatePath, replacements) {
  let html = fs.readFileSync(templatePath, 'utf8');
  for (const [key, val] of Object.entries(replacements)) {
    html = html.split(key).join(String(val));
  }
  return html;
}

function escapeAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

app.get('/', (req, res) => sendHtml(res, 'index.html'));
app.get('/shop', (req, res) => sendHtml(res, 'shop.html'));
app.get('/blogs', (req, res) => sendHtml(res, 'blogs.html'));
app.get('/cart', (req, res) => sendHtml(res, 'cart.html'));
app.get('/auth', (req, res) => sendHtml(res, 'auth.html'));
app.get('/orders', (req, res) => sendHtml(res, 'orders.html'));
app.get('/admin', (req, res) => sendHtml(res, 'admin.html'));
app.get('/about', (req, res) => sendHtml(res, 'about.html'));
app.get('/privacy', (req, res) => sendHtml(res, 'privacy.html'));

// Dynamic SEO meta injection for Product detail pages
app.get('/product/:slug', async (req, res) => {
  try {
    const slug = cleanString(req.params.slug, 160);
    const product = await get(
      `SELECT p.*, c.name AS category_name, c.slug AS category_slug
       FROM products p JOIN categories c ON c.id = p.category_id
       WHERE p.slug = ?`,
      [slug]
    );
    const templatePath = path.join(PUBLIC_DIR, 'product.html');
    if (!product) {
      return res.status(404).sendFile(templatePath);
    }
    const baseUrl = getBaseUrl(req);
    const canonical = `${baseUrl}/product/${product.slug}`;
    const imgAbs = product.image_url.startsWith('http') ? product.image_url : `${baseUrl}${product.image_url}`;
    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: product.name,
      image: [imgAbs],
      description: product.description || product.short_desc,
      brand: { '@type': 'Brand', name: 'INNOVESTA' },
      category: product.category_name,
      offers: {
        '@type': 'Offer',
        url: canonical,
        priceCurrency: 'INR',
        price: Number(product.price).toFixed(2),
        availability: product.stock > 0 ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock'
      }
    });

    const html = injectMeta(templatePath, {
      '__META_TITLE__': escapeAttr(`${product.name} | INNOVESTA`),
      '__META_DESC__': escapeAttr(product.short_desc || product.description.slice(0, 155)),
      '__META_KEYWORDS__': escapeAttr(`${product.name}, ${product.category_name}, buy ${product.name} online, INNOVESTA clothing, modern apparel India`),
      '__CANONICAL_URL__': escapeAttr(canonical),
      '__OG_IMAGE__': escapeAttr(imgAbs),
      '__JSON_LD__': jsonLd
    });
    res.type('html').send(html);
  } catch (err) {
    console.error('Product SEO page error:', err);
    res.status(500).sendFile(path.join(PUBLIC_DIR, 'product.html'));
  }
});

// Dynamic SEO meta injection for Blog detail pages
app.get('/blog/:slug', async (req, res) => {
  try {
    const slug = cleanString(req.params.slug, 200);
    const blog = await get('SELECT * FROM blogs WHERE slug = ?', [slug]);
    const templatePath = path.join(PUBLIC_DIR, 'blog-detail.html');
    if (!blog) {
      return res.status(404).sendFile(templatePath);
    }
    const baseUrl = getBaseUrl(req);
    const canonical = `${baseUrl}/blog/${blog.slug}`;
    const imgAbs = blog.cover_image.startsWith('http') ? blog.cover_image : `${baseUrl}${blog.cover_image}`;
    const jsonLd = JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: blog.title,
      description: blog.meta_desc,
      image: [imgAbs],
      datePublished: blog.published_at,
      author: { '@type': 'Person', name: blog.author },
      publisher: { '@type': 'Organization', name: 'INNOVESTA' },
      mainEntityOfPage: { '@type': 'WebPage', '@id': canonical }
    });

    const html = injectMeta(templatePath, {
      '__META_TITLE__': escapeAttr(blog.meta_title),
      '__META_DESC__': escapeAttr(blog.meta_desc),
      '__META_KEYWORDS__': escapeAttr(blog.meta_keywords),
      '__CANONICAL_URL__': escapeAttr(canonical),
      '__OG_IMAGE__': escapeAttr(imgAbs),
      '__JSON_LD__': jsonLd
    });
    res.type('html').send(html);
  } catch (err) {
    console.error('Blog SEO page error:', err);
    res.status(500).sendFile(path.join(PUBLIC_DIR, 'blog-detail.html'));
  }
});

// 404 fallback
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

initDB()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`INNOVESTA server running on http://localhost:${PORT}`);
      console.log(`SQLite DB path: ${DB_PATH}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
