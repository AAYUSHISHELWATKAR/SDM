const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { hashPasswordSHA1 } = require('./lib/auth');

const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(__dirname, 'data', 'innovesta.sqlite');

const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const db = new sqlite3.Database(DB_PATH);

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

async function initDB() {
  await run('PRAGMA foreign_keys = ON');
  await run('PRAGMA journal_mode = WAL');
  await run('PRAGMA busy_timeout = 5000');

  await run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      contact_no TEXT NOT NULL,
      address TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user', 'admin')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      short_desc TEXT DEFAULT '',
      description TEXT DEFAULT '',
      price REAL NOT NULL,
      compare_price REAL,
      stock INTEGER NOT NULL DEFAULT 0,
      image_url TEXT DEFAULT '',
      badge TEXT DEFAULT '',
      featured INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE RESTRICT
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS discounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE COLLATE NOCASE,
      description TEXT DEFAULT '',
      type TEXT NOT NULL CHECK(type IN ('percent', 'flat')),
      value REAL NOT NULL,
      min_order REAL NOT NULL DEFAULT 0,
      max_discount REAL,
      active INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL UNIQUE,
      user_id INTEGER,
      customer_name TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_contact TEXT NOT NULL,
      shipping_address TEXT NOT NULL,
      subtotal REAL NOT NULL,
      discount_code TEXT,
      discount_amount REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled')),
      payment_method TEXT NOT NULL DEFAULT 'Cash on Delivery',
      placed_by_admin INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id INTEGER,
      product_name TEXT NOT NULL,
      unit_price REAL NOT NULL,
      quantity INTEGER NOT NULL,
      line_total REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS blogs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      meta_title TEXT NOT NULL,
      meta_desc TEXT NOT NULL,
      meta_keywords TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      content_html TEXT NOT NULL,
      cover_image TEXT NOT NULL,
      author TEXT NOT NULL,
      category TEXT NOT NULL,
      read_time TEXT NOT NULL,
      published_at TEXT NOT NULL
    )
  `);

  await run(`
    CREATE TABLE IF NOT EXISTS newsletter_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  await run('CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id)');
  await run('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)');
  await run('CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id)');

  await seedInitialData();
}

async function seedInitialData() {
  // 1. Seed default Admin account (admin@gmail.com / Admin@123 hashed with SHA1)
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@gmail.com').toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || 'Admin@123';
  const existingAdmin = await get('SELECT id FROM users WHERE email = ?', [adminEmail]);
  if (!existingAdmin) {
    await run(
      `INSERT INTO users (name, email, contact_no, address, password_hash, role)
       VALUES (?, ?, ?, ?, ?, 'admin')`,
      [
        'INNOVESTA Admin',
        adminEmail,
        '9999999999',
        'INNOVESTA Studio, Bengaluru, Karnataka',
        hashPasswordSHA1(adminPassword)
      ]
    );
  }

  // 2. Seed Clothing Categories if empty
  const catCount = await get('SELECT COUNT(*) AS cnt FROM categories');
  if (catCount.cnt === 0) {
    const categories = [
      ['Outerwear & Jackets', 'outerwear-jackets', 'Structured linen blazers, weatherproof bombers, and layered silhouettes.', '/images/prod-blazer.svg'],
      ['Shirts & Tops', 'shirts-tops', 'Crisp relaxed Oxford overshirts and heavyweight 280 GSM combed cotton tees.', '/images/prod-overshirt.svg'],
      ['Bottoms & Denim', 'bottoms-denim', 'Pleated wide-leg tailored trousers and tapered selvedge denim jeans.', '/images/prod-denim.svg'],
      ['Knitwear & Essentials', 'knitwear-essentials', 'Fine-gauge merino ribbed sweaters and loopback cotton hoodies.', '/images/prod-sweater.svg']
    ];
    for (const c of categories) {
      await run(
        'INSERT INTO categories (name, slug, description, image_url) VALUES (?, ?, ?, ?)',
        c
      );
    }
  }

  // 3. Seed Clothing Products if empty
  const prodCount = await get('SELECT COUNT(*) AS cnt FROM products');
  if (prodCount.cnt === 0) {
    const cats = await all('SELECT id, slug FROM categories');
    const catMap = Object.fromEntries(cats.map((c) => [c.slug, c.id]));

    const products = [
      {
        category_id: catMap['outerwear-jackets'],
        name: 'Structured Linen Blazer',
        slug: 'structured-linen-blazer',
        short_desc: 'Breathable Belgian-blend linen blazer with unlined drape and horn buttons.',
        description: 'Cut in a modern relaxed silhouette from 240 GSM washed linen-cotton twill, the Structured Linen Blazer transitions seamlessly from studio meetings to evening dinners. Finished with soft unpadded shoulders, dual welt pockets, and breathable Bemberg sleeve lining. Available in sizes S–XXL.',
        price: 4999,
        compare_price: 6499,
        stock: 30,
        image_url: '/images/prod-blazer.svg',
        badge: 'Bestseller',
        featured: 1
      },
      {
        category_id: catMap['outerwear-jackets'],
        name: 'Urban Utility Bomber Jacket',
        slug: 'urban-utility-bomber-jacket',
        short_desc: 'Water-repellent matte nylon bomber with brushed metal zip and utility sleeve pocket.',
        description: 'Engineered with a PFC-free DWR finish over tightly woven recycled nylon, this matte obsidian bomber sheds light rain while staying featherlight. Features ribbed storm cuffs, double-ended matte zipper, and insulated quilted interior pocket. Available in sizes S–XXL.',
        price: 3899,
        compare_price: 4999,
        stock: 24,
        image_url: '/images/prod-bomber.svg',
        badge: 'New Drop',
        featured: 1
      },
      {
        category_id: catMap['shirts-tops'],
        name: 'Oxford Relaxed Overshirt',
        slug: 'oxford-relaxed-overshirt',
        short_desc: 'Heavyweight sky-blue combed Oxford cotton cut for effortless layering.',
        description: 'Woven from long-staple 2-ply cotton yarn and garment-washed for lived-in softness from day one. Wear it buttoned sharp or open over a heavyweight white tee. Mother-of-pearl buttons, box-pleat back yoke, and reinforced flat-felled seams. Sizes S–XXL.',
        price: 2299,
        compare_price: 2999,
        stock: 48,
        image_url: '/images/prod-overshirt.svg',
        badge: 'Popular',
        featured: 1
      },
      {
        category_id: catMap['shirts-tops'],
        name: 'Heavyweight Cotton Essential Tee',
        slug: 'heavyweight-cotton-essential-tee',
        short_desc: '280 GSM boxy-fit combed cotton crewneck tee with zero-twist neckline.',
        description: 'Our signature everyday staple. Knitted from 100% organic 280 GSM long-staple cotton that holds its crisp boxy drape wash after wash without turning sheer. Finished with a thick 2.5cm ribbed collar and subtle woven hem tag. Sizes XS–XXL.',
        price: 999,
        compare_price: 1499,
        stock: 95,
        image_url: '/images/prod-tee.svg',
        badge: 'Core Staple',
        featured: 1
      },
      {
        category_id: catMap['bottoms-denim'],
        name: 'Pleated Wide-Leg Trousers',
        slug: 'pleated-wide-leg-trousers',
        short_desc: 'Double-pleat architectural drape crafted in wrinkle-resistant wool-blend twill.',
        description: 'Tailored for movement and effortless proportion, these stone-charcoal wide-leg trousers feature crisp double front pleats, extended waist tab closure, and deep slash pockets. Breathable enough for warm commutes and refined enough for evening wear. Sizes 28–38.',
        price: 2799,
        compare_price: 3599,
        stock: 36,
        image_url: '/images/prod-trousers.svg',
        badge: 'Staff Pick',
        featured: 1
      },
      {
        category_id: catMap['bottoms-denim'],
        name: 'Selvedge Tapered Denim Jeans',
        slug: 'selvedge-tapered-denim-jeans',
        short_desc: '14oz raw-indigo red-line selvedge denim with modern room-to-taper cut.',
        description: 'Shuttle-loom woven 14oz cotton denim finished with classic amber chain-stitched hems, oxidized copper rivets, and clean red-line selvedge outseams built to mold uniquely to your stride over years of wear. Sizes 28–38.',
        price: 3199,
        compare_price: 4199,
        stock: 29,
        image_url: '/images/prod-denim.svg',
        badge: 'Limited',
        featured: 1
      },
      {
        category_id: catMap['knitwear-essentials'],
        name: 'Merino Ribbed Crewneck Sweater',
        slug: 'merino-ribbed-crewneck-sweater',
        short_desc: 'Fine-gauge 100% extra-fine merino wool knit in signature deep indigo.',
        description: 'Naturally temperature-regulating, odor-resistant, and impossibly soft against the skin. Knitted on 12-gauge flatbeds with full-fashioned raglan seams and memory-holding ribbed cuffs. Hand-wash friendly and built to resist pilling. Sizes S–XXL.',
        price: 3499,
        compare_price: 4499,
        stock: 22,
        image_url: '/images/prod-sweater.svg',
        badge: 'Winter Edit',
        featured: 1
      },
      {
        category_id: catMap['knitwear-essentials'],
        name: 'Loopback Minimalist Hoodie',
        slug: 'loopback-minimalist-hoodie',
        short_desc: '420 GSM French terry drop-shoulder hoodie in warm terracotta clay.',
        description: 'Structured enough to frame the shoulders with zero sag. Cut from unbrushed 420 GSM cotton loopback terry with a self-lined double-layer hood, tonal kangaroo pocket, and pre-shrunk finish so the fit stays exact after every laundry cycle. Sizes S–XXL.',
        price: 2499,
        compare_price: 3299,
        stock: 44,
        image_url: '/images/prod-hoodie.svg',
        badge: 'Eco Craft',
        featured: 1
      }
    ];

    for (const p of products) {
      await run(
        `INSERT INTO products (category_id, name, slug, short_desc, description, price, compare_price, stock, image_url, badge, featured)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.category_id, p.name, p.slug, p.short_desc, p.description,
          p.price, p.compare_price, p.stock, p.image_url, p.badge, p.featured
        ]
      );
    }
  }

  // 4. Seed Discounts if empty
  const discCount = await get('SELECT COUNT(*) AS cnt FROM discounts');
  if (discCount.cnt === 0) {
    await run(
      `INSERT INTO discounts (code, description, type, value, min_order, max_discount, active, expires_at)
       VALUES
       ('INNOVESTA10', 'Welcome 10% off on orders above ₹1,499', 'percent', 10, 1499, 2000, 1, '2027-12-31'),
       ('STYLE500', 'Flat ₹500 off on wardrobe orders above ₹3,999', 'flat', 500, 3999, NULL, 1, '2027-12-31'),
       ('DROP15', '15% off outerwear & knitwear orders above ₹5,999', 'percent', 15, 5999, 2500, 1, '2027-06-30')`
    );
  }

  // 5. Seed 3 Technical Apparel & Fashion-Tech Blogs if empty
  const blogCount = await get('SELECT COUNT(*) AS cnt FROM blogs');
  if (blogCount.cnt === 0) {
    const blogs = [
      {
        slug: 'fabric-gsm-weave-density-cotton-guide',
        title: 'Fabric GSM, Weave Density & Drape: The Engineering Behind Premium Cotton',
        meta_title: 'Fabric GSM & Cotton Weave Guide | INNOVESTA Textile Journal',
        meta_desc: 'Learn how GSM (grams per square meter), yarn staple length, and weave geometry determine how t-shirts, overshirts, and hoodies drape, breathe, and last.',
        meta_keywords: 'fabric GSM explained, 280 GSM cotton t-shirt, Oxford vs twill weave, textile engineering, long staple cotton, INNOVESTA clothing blog',
        excerpt: 'Why two 100% cotton tees can feel completely different: a clear technical breakdown of GSM, yarn ply, torque control, and weave architecture.',
        cover_image: '/images/blog-fabric-gsm.svg',
        author: 'Meera Iyer · Textile Systems',
        category: 'Textile Engineering',
        read_time: '6 min read',
        published_at: '2026-12-10',
        content_html: `
          <p class="lead">When shoppers compare two garments both labeled "100% Cotton," the label hides almost everything that determines comfort, structure, and longevity. The real difference lives in three engineering metrics: <strong>GSM (grams per square meter)</strong>, <strong>staple length</strong>, and <strong>weave geometry</strong>.</p>

          <h2>1. Decoding GSM (Grams per Square Meter)</h2>
          <p>GSM measures the exact weight of a one-meter-by-one-meter swatch of fabric. It does not strictly mean "better," it defines the garment's purpose and silhouette:</p>
          <ul>
            <li><strong>140–170 GSM:</strong> Featherlight summer jerseys ideal for layering under shirts, though prone to wrinkling and neckline distortion.</li>
            <li><strong>240–280 GSM:</strong> The sweet spot for architectural tees (like the <strong>Heavyweight Cotton Essential Tee</strong>). Heavy enough to fall straight off the shoulders without clinging.</li>
            <li><strong>380–450 GSM:</strong> Dense French terry loopback used in structured hoodies that retain volume year after year.</li>
          </ul>

          <h2>2. Combed Long-Staple Yarn & Pilling Resistance</h2>
          <p>Short cotton fibers leave protruding fiber ends along the spun yarn. Friction during washing causes those loose ends to tangle into pills. Combing long-staple cotton removes short fibers before spinning, yielding smoother surface sheen, stronger seam tensile strength, and dramatic wash durability.</p>

          <h2>3. Pre-Shrinking & Zero-Torque Finishing</h2>
          <p>Ever notice a cheap t-shirt's side seam twisting diagonally after two washes? That happens when residual twist tension releases in hot water. Proper enzyme washing and compacting pre-shrinks the knit horizontally and vertically so the silhouette holds true long term.</p>

          <blockquote>"Great clothing feels effortless precisely because the invisible math—yarn twist, GSM, and shrinkage control—was solved long before cutting the pattern."</blockquote>
        `
      },
      {
        slug: 'breathable-membranes-dwr-outerwear-science',
        title: 'Breathable Membranes vs. DWR Shells: How Weatherproof Jackets Actually Work',
        meta_title: 'Waterproof Breathable Jacket Science | INNOVESTA Journal',
        meta_desc: 'Understand how 3-layer outerwear keeps rain out while venting body heat: DWR coatings, microporous membranes, seam taping, and breathability ratings.',
        meta_keywords: 'DWR coating explained, waterproof breathable jacket, microporous ePTFE membrane, outerwear engineering, bomber jacket tech, INNOVESTA',
        excerpt: 'A rain jacket can easily block water—the hard part is letting your body vapor escape. Here is how modern technical shells solve the paradox.',
        cover_image: '/images/blog-outerwear.svg',
        author: 'Kabir Nair · Apparel Tech',
        category: 'Outerwear Tech',
        read_time: '5 min read',
        published_at: '2026-12-14',
        content_html: `
          <p class="lead">A plastic tarp is 100% waterproof, yet ten minutes of brisk walking inside one leaves you soaked in trapped condensation. Modern technical outerwear solves this thermodynamics problem using <strong>micro-scale geometry</strong> and smart surface chemistry.</p>

          <h2>1. Layer 1: DWR Face Fabric</h2>
          <p>The outer nylon or polyester weave carries a <strong>Durable Water Repellent (DWR)</strong> treatment that lowers surface energy. Instead of soaking into the yarn, raindrops bead up and roll straight off. Modern PFC-free formulations deliver strong beading with lower environmental persistence.</p>

          <h2>2. Layer 2: The Microporous Membrane</h2>
          <p>Bonded beneath the shell sits an ultra-thin membrane punched with billions of pores per square inch. Each pore is roughly <strong>20,000 times smaller</strong> than a liquid water droplet—yet <strong>700 times larger</strong> than a single water vapor molecule. Rain stays outside; sweat vapor diffuses outward driven by natural temperature and humidity gradients.</p>

          <h2>3. Layer 3: Breathable Backer & Construction</h2>
          <ul>
            <li><strong>Tricot Backers:</strong> Protect the membrane from skin oils and friction while gliding smoothly over knitwear or Oxford shirts.</li>
            <li><strong>Tightly Woven Nylon Twill:</strong> For everyday city jackets like the <strong>Urban Utility Bomber</strong>, dense weave + DWR sheds unexpected showers while remaining dramatically quieter and softer than stiff alpine shells.</li>
          </ul>

          <blockquote>"True everyday outerwear balances storm resistance, acoustic quietness, and drape so you never feel dressed for a glacier on your morning commute."</blockquote>
        `
      },
      {
        slug: 'inside-sqlite-wal-mode-modern-web-apps',
        title: 'Inside SQLite WAL Mode: How Lightweight Databases Power Modern Fashion Stores',
        meta_title: 'SQLite WAL Mode for Fast E-Commerce Web Apps | INNOVESTA Engineering',
        meta_desc: 'Discover how SQLite Write-Ahead Logging (WAL) enables concurrent reads, sub-millisecond product queries, and zero-ops deployment for Node.js apparel stores.',
        meta_keywords: 'SQLite WAL mode, Node.js SQLite e-commerce, fast fashion web app architecture, Render deploy SQLite, INNOVESTA tech blog',
        excerpt: 'From instant catalog filtering to atomic checkout stock updates, see how SQLite Write-Ahead Logging keeps modern Node.js storefronts blazing fast.',
        cover_image: '/images/blog-sqlite.jpg',
        author: 'Rohan Desai · Backend Architecture',
        category: 'Web Engineering',
        read_time: '7 min read',
        published_at: '2026-12-18',
        content_html: `
          <p class="lead">Online shoppers abandon slow product grids in seconds. While legacy architectures ship heavy database clusters with network round-trips for every filter click, modern <strong>SQLite + Write-Ahead Logging (WAL)</strong> delivers in-process speed with rock-solid ACID durability.</p>

          <h2>1. Classic Rollback Journal vs. WAL Mode</h2>
          <p>In SQLite's default rollback mode, writes lock the main database file and temporarily stall concurrent readers. Enabling <code>PRAGMA journal_mode = WAL;</code> reverses the flow:</p>
          <ul>
            <li>The main database file stays clean and readable during active checkouts.</li>
            <li>Every mutation appends sequentially to a separate <code>-wal</code> file.</li>
            <li>Browsers filtering shirts, blazers, and denim read consistent snapshots concurrently without waiting on writers.</li>
          </ul>

          <h2>2. Why Sequential Appends Stay Sub-Millisecond</h2>
          <p>Without TCP handshakes, connection-pool latency, or cross-host serialization, fetching Innovesta's entire clothing catalog, active coupon rules, or journal posts completes in <strong>under 1 millisecond</strong> right inside the Node.js process.</p>

          <h2>3. Practical Checklist for Production Storefronts</h2>
          <ul>
            <li>Enable <code>PRAGMA foreign_keys = ON;</code> to protect relational integrity across orders, items, and categories.</li>
            <li>Set <code>PRAGMA busy_timeout = 5000;</code> so simultaneous checkout drops queue cleanly instead of failing.</li>
            <li>Configure <code>DB_PATH</code> to point to a persistent mounted disk when deploying on platforms like Render.</li>
          </ul>

          <blockquote>"Simple architectures fail less often. Fast catalog reads, atomic inventory deductions, and zero-ops reliability give designers more time to obsess over the garments themselves."</blockquote>
        `
      }
    ];

    for (const b of blogs) {
      await run(
        `INSERT INTO blogs (slug, title, meta_title, meta_desc, meta_keywords, excerpt, content_html, cover_image, author, category, read_time, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.slug, b.title, b.meta_title, b.meta_desc, b.meta_keywords,
          b.excerpt, b.content_html, b.cover_image, b.author, b.category,
          b.read_time, b.published_at
        ]
      );
    }
  }

  // 6. Seed 1 sample order so Admin dashboard looks alive immediately
  const orderCount = await get('SELECT COUNT(*) AS cnt FROM orders');
  if (orderCount.cnt === 0) {
    const sampleUserEmail = 'priya.sharma@example.com';
    await run(
      `INSERT OR IGNORE INTO users (name, email, contact_no, address, password_hash, role)
       VALUES (?, ?, ?, ?, ?, 'user')`,
      [
        'Priya Sharma',
        sampleUserEmail,
        '9876543210',
        '42 Indiranagar 100ft Rd, Bengaluru, 560038',
        hashPasswordSHA1('Priya@123')
      ]
    );
    const priya = await get('SELECT id FROM users WHERE email = ?', [sampleUserEmail]);
    const blazer = await get('SELECT id, name, price FROM products WHERE slug = ?', ['structured-linen-blazer']);
    const tee = await get('SELECT id, name, price FROM products WHERE slug = ?', ['heavyweight-cotton-essential-tee']);
    if (priya && blazer && tee) {
      const sub = blazer.price + tee.price;
      const disc = Math.round(sub * 0.10);
      const tot = sub - disc;
      const o = await run(
        `INSERT INTO orders (order_number, user_id, customer_name, customer_email, customer_contact, shipping_address, subtotal, discount_code, discount_amount, total, status, payment_method, placed_by_admin, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [
          'INV-2026-1001',
          priya.id,
          'Priya Sharma',
          sampleUserEmail,
          '9876543210',
          '42 Indiranagar 100ft Rd, Bengaluru, 560038',
          sub,
          'INNOVESTA10',
          disc,
          tot,
          'Delivered',
          'UPI',
          'Size L blazer & Size M tee'
        ]
      );
      await run(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
         VALUES (?, ?, ?, ?, 1, ?), (?, ?, ?, ?, 1, ?)`,
        [o.lastID, blazer.id, blazer.name, blazer.price, blazer.price,
         o.lastID, tee.id, tee.name, tee.price, tee.price]
      );
    }
  }
}

module.exports = {
  db,
  DB_PATH,
  run,
  get,
  all,
  initDB
};
