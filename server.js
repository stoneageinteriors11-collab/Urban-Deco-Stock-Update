require('dotenv').config();
const express = require('express');
const path    = require('path');
const fs      = require('fs');

const uploadRoutes  = require('./routes/upload');
const shopifyRoutes = require('./routes/shopify');
const { router: authRoutes, loadToken } = require('./routes/auth');
const { requireLogin, setupProblem } = require('./utils/requireLogin');

const app  = express();
const PORT = process.env.PORT || 3000;

// Ensure uploads folder exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);

const stockSyncRoutes  = require('./routes/stocksync'); 
const imageSyncRoutes  = require('./routes/imagesync');   // Step 7 — Image Sync (manual)
const brandRoutes      = require('./routes/brandsync');   // Other Brands — stock update
const brandImportRoutes = require('./routes/brandimport'); // Import new brand (CFS export → draft products)

// ── Middleware ────────────────────────────────────────────────────────────────
// Render sits behind a proxy: needed so the login cookie is marked Secure
app.set('trust proxy', 1);
// The login check comes FIRST: before the body parsers, the HTML pages and every route
app.use(requireLogin());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// (token and brand list are loaded in start(), below)

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/auth', authRoutes);
app.use('/api', uploadRoutes);
app.use('/api/shopify', shopifyRoutes);
app.use('/api/stock', stockSyncRoutes);
app.use('/api/images', imageSyncRoutes);
app.use('/api/brands', brandRoutes);
app.use('/api/brand-import', brandImportRoutes);
app.use('/api/default-colours', require('./routes/defaultcolours'));
app.use('/api/store-health', require('./routes/storehealth'));
app.use('/api/rename', require('./routes/rename'));
app.use('/api/richmond', require('./routes/richmondprice'));
app.use('/api/catalog', require('./routes/catalog'));
app.use('/api/stock-pricing', require('./routes/stockpricing'));
app.use('/api/google-feed', require('./routes/googlefeed'));

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

// ── Serve frontend ────────────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

function start() {
  // Load any previously saved OAuth token into memory on startup
  loadToken();
  // Brands added through "Import new brand" are saved in Shopify (shop metafield) — add them to the brand list
  require('./utils/brandStore').loadAtStartup();
  const problem = setupProblem();
  if (problem) console.error(`⛔ ${problem}`);
  app.listen(PORT, () => {
    console.log(`✅ Variant Sync Tool running at http://localhost:${PORT}`);
  });
}

if (require.main === module) start();
module.exports = app;
