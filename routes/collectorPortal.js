const express = require('express');
const router = express.Router();
const { getSetting, getCurrentDateInTimezone, getSettings, formatDateLocal, getNowLocal, formatTimeLocal, parseDateInTimezone } = require('../config/settingsManager');
const { logger } = require('../config/logger');
const db = require('../config/database');
const billingSvc = require('../services/billingService');
const customerSvc = require('../services/customerService');
const adminSvc = require('../services/adminService');
const attendanceSvc = require('../services/attendanceService');
const pdfSvc = require('../services/pdfInvoiceService');
const whatsappService = require('../services/whatsappService');
const collectorNotifSvc = require('../services/collectorNotifService');
const { uploadAttendance, removeAttendanceFile } = require('../middleware/attendanceUpload');

function requireCollectorSession(req, res, next) {
  if (req.session && req.session.isCollector && req.session.collectorId) return next();
  return res.redirect('/collector/login');
}

function requireCollectorApi(req, res, next) {
  if (req.session && req.session.isCollector && req.session.collectorId) return next();
  return res.status(401).json({ ok: false, message: 'Sesi login kolektor telah berakhir. Silakan login kembali.' });
}

function company() {
  return getSetting('company_header', 'ISP App');
}

function flashMsg(req) {
  const m = req.session._msg;
  delete req.session._msg;
  return m || null;
}

// Ensure collector_settlements table exists
try {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS collector_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      collector_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      method TEXT NOT NULL DEFAULT 'cash',
      note TEXT,
      proof_file TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      decided_by_role TEXT,
      decided_by_name TEXT,
      decided_note TEXT,
      created_at DATETIME DEFAULT (datetime('now', 'localtime')),
      decided_at DATETIME
    )
  `).run();
} catch (e) {
  logger.error('Failed to create collector_settlements table: ' + e.message);
}

router.use((req, res, next) => {
  res.locals.session = req.session;
  res.locals.settings = getSettings();
  res.locals.formatDateLocal = formatDateLocal;
  res.locals.formatTimeLocal = formatTimeLocal;
  res.locals.parseDateInTimezone = parseDateInTimezone;
  res.locals.getNowLocal = getNowLocal;
  next();
});

let loginRateLimiter = (req, res, next) => next();
try {
  const rlMod = require('../middleware/rateLimiter');
  if (rlMod && typeof rlMod.loginRateLimiter === 'function') {
    loginRateLimiter = rlMod.loginRateLimiter;
  }
} catch (e) {}

router.get('/login', (req, res) => {
  if (req.session && req.session.isCollector) return res.redirect('/collector');
  res.render('collector/login', { title: 'Login Kolektor', company: company(), error: null });
});

router.post('/login', loginRateLimiter, express.urlencoded({ extended: true }), (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const collector = adminSvc.authenticateCollector(username, password);
  if (collector) {
    req.session.isCollector = true;
    req.session.collectorId = collector.id;
    req.session.collectorName = collector.name;
    req.session.collectorUsername = collector.username;
    req.session.collectorArea = collector.area || '';
    return res.redirect('/collector');
  }
  return res.render('collector/login', { title: 'Login Kolektor', company: company(), error: 'Username atau password salah!' });
});

router.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/collector/login');
});

// ─── COLLECTOR ATTENDANCE ────────────────────────────────────────────────────
router.get('/attendance', requireCollectorSession, (req, res) => {
  try {
    const collectorId = req.session.collectorId;
    const collectorName = req.session.collectorName;
    
    const todayAttendance = attendanceSvc.getTodayAttendance('collector', collectorId);
    const history = attendanceSvc.getAttendanceHistory('collector', collectorId, 10);
    
    const now = getCurrentDateInTimezone();
    const summary = attendanceSvc.getMonthlyAttendanceSummary(
      'collector', 
      collectorId, 
      now.getFullYear(), 
      now.getMonth() + 1
    );
    
    res.render('collector/attendance', {
      title: 'Absensi',
      company: company(),
      activePage: 'attendance',
      collectorName,
      todayAttendance,
      history,
      summary,
      msg: flashMsg(req)
    });
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal memuat absensi: ' + e.message };
    res.redirect('/collector');
  }
});

router.post('/attendance/checkin', requireCollectorSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const collectorId = req.session.collectorId;
    const collectorName = req.session.collectorName;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-in wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah melakukan check-in hari ini' });
    }
    
    const result = attendanceSvc.checkIn({
      employee_type: 'collector',
      employee_id: collectorId,
      employee_name: collectorName,
      lat: req.body.lat || '',
      lng: req.body.lng || '',
      note: req.body.note || '',
      photo: req.file ? '/uploads/attendance/' + req.file.filename : ''
    });
    
    res.json({ success: true, message: 'Check-in berhasil!', id: result.lastInsertRowid });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-in: ' + e.message });
  }
});

router.post('/attendance/checkout', requireCollectorSession, uploadAttendance.single('photo'), (req, res) => {
  try {
    const collectorId = req.session.collectorId;

    if (!req.file) {
      return res.json({ success: false, message: 'Foto check-out wajib diunggah' });
    }
    
    const today = attendanceSvc.getTodayAttendance('collector', collectorId);
    if (!today) {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda belum check-in hari ini' });
    }
    
    if (today.status === 'checked_out') {
      removeAttendanceFile(req.file);
      return res.json({ success: false, message: 'Anda sudah check-out hari ini' });
    }
    
    attendanceSvc.checkOut(today.id, {
      lat: req.body.lat || '',
      lng: req.body.lng || '',
      note: req.body.note || '',
      photo: req.file ? '/uploads/attendance/' + req.file.filename : ''
    });
    
    res.json({ success: true, message: 'Check-out berhasil!' });
  } catch (e) {
    removeAttendanceFile(req.file);
    res.json({ success: false, message: 'Gagal check-out: ' + e.message });
  }
});

router.get('/', requireCollectorSession, (req, res) => {
  const now = new Date();
  const month = Math.max(1, Math.min(12, parseInt(req.query.month || (now.getMonth() + 1), 10) || (now.getMonth() + 1)));
  const year = parseInt(req.query.year || now.getFullYear(), 10) || now.getFullYear();
  const status = String(req.query.status || 'all').trim(); // all, unpaid, paid
  const search = String(req.query.search || '').trim();
  const scope = String(req.query.scope || '').trim(); // today, unpaid, isolir, multi, all
  const todayDay = now.getDate();

  const collectorId = Number(req.session.collectorId || 0);
  const collectorObj = db.prepare('SELECT area FROM collectors WHERE id = ?').get(collectorId);
  const collectorArea = String(collectorObj?.area || req.session.collectorArea || '').trim();
  req.session.collectorArea = collectorArea;

  let collectorAreaList = [];
  if (collectorArea) {
    try {
      if (collectorArea.startsWith('[')) {
        collectorAreaList = JSON.parse(collectorArea);
      }
    } catch (e) {}
    if (!collectorAreaList.length) {
      collectorAreaList = collectorArea.split(/[,;|]/).map(s => s.trim()).filter(Boolean);
    }
  }

  let collectorWhere = '(c.collector_id = ? OR c.collector_id IS NULL OR c.collector_id = 0)';
  let collectorParams = [collectorId];
  if (collectorAreaList.length === 1) {
    collectorWhere = '(c.collector_id = ? OR ((c.collector_id IS NULL OR c.collector_id = 0) AND LOWER(TRIM(c.area)) = LOWER(TRIM(?))))';
    collectorParams = [collectorId, collectorAreaList[0]];
  } else if (collectorAreaList.length > 1) {
    const placeholders = collectorAreaList.map(() => 'LOWER(TRIM(?))').join(',');
    collectorWhere = `(c.collector_id = ? OR ((c.collector_id IS NULL OR c.collector_id = 0) AND LOWER(TRIM(c.area)) IN (${placeholders})))`;
    collectorParams = [collectorId, ...collectorAreaList];
  }
  
  const periodYm = `${year}-${String(month).padStart(2, '0')}`;
  collectorNotifSvc.ensureCollectorPromisesTable();

  const deferredSql = collectorNotifSvc.getDeferredOrNewInstallSql('c');
  let q = `
    SELECT c.id as customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           c.address as customer_address,
           c.area as customer_area,
           c.pppoe_username,
           c.genieacs_tag,
           c.connection_type,
           c.static_ip,
           c.status as customer_status,
           c.install_date,
           c.billing_start_month,
           c.isolate_day,
           c.billing_day as regular_billing_day,
           cp.promised_day as promised_day,
           COALESCE(cp.promised_day, c.billing_day, c.isolate_day) as billing_day,
           c.lat, c.lng,
           c.collector_id,
           p.name as package_name,
           p.price as package_price,
           r.name as router_name,
           i.id as invoice_id,
           i.status as invoice_status,
           i.status as status,
           i.amount as invoice_amount,
           COALESCE(i.amount, p.price, 0) as amount,
           (i.id IS NULL AND ${deferredSql}) as is_new_install,
           i.period_month,
           i.period_year
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN routers r ON c.router_id = r.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    ${collectorNotifSvc.getPromiseJoinSql('cp')}
    WHERE ${collectorWhere}
  `;
  const params = [periodYm, periodYm, month, year, month, year, ...collectorParams];

  if (scope === 'today') {
    q += ' AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day) = ?';
    params.push(todayDay);
  } else if (scope === 'isolir') {
    q += " AND c.status = 'suspended'";
  } else if (scope === 'unpaid') {
    q += ` AND (i.status = 'unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql}))`;
    params.push(periodYm, periodYm);
  } else if (scope === 'paid') {
    q += " AND i.status = 'paid'";
  } else if (scope === 'new_install') {
    q += ` AND (i.id IS NULL AND ${deferredSql})`;
    params.push(periodYm, periodYm);
  } else if (scope === 'multi') {
    q += `
      AND c.id IN (
        SELECT customer_id FROM invoices
        WHERE status='unpaid'
        GROUP BY customer_id
        HAVING COUNT(1) > 1
      )
    `;
  }

  if (status === 'unpaid') {
    q += ` AND (i.status = 'unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql}))`;
    params.push(periodYm, periodYm);
  } else if (status === 'paid') {
    q += " AND i.status = 'paid'";
  } else if (status === 'new_install') {
    q += ` AND (i.id IS NULL AND ${deferredSql})`;
    params.push(periodYm, periodYm);
  }

  if (search) {
    q += ' AND (c.name LIKE ? OR c.phone LIKE ? OR c.area LIKE ? OR c.genieacs_tag LIKE ? OR c.pppoe_username LIKE ?)';
    const like = `%${search}%`;
    params.push(like, like, like, like, like);
  }
  q += ' ORDER BY c.name ASC, c.id DESC LIMIT 500';
  const list = db.prepare(q).all(...params);

  const summaryPeriod = db.prepare(`
    SELECT
      COUNT(DISTINCT c.id) as total_customer_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) THEN 1 ELSE 0 END) as unpaid_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as unpaid_total,
      SUM(CASE WHEN i.status='paid' THEN 1 ELSE 0 END) as paid_count,
      SUM(CASE WHEN i.status='paid' THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as paid_total,
      SUM(CASE WHEN (i.id IS NULL AND ${deferredSql}) THEN 1 ELSE 0 END) as new_install_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day)=? THEN 1 ELSE 0 END) as today_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day)=? THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as today_total,
      SUM(CASE WHEN c.status='suspended' THEN 1 ELSE 0 END) as isolir_count,
      SUM(CASE WHEN c.status='suspended' THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as isolir_total
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month=? AND i.period_year=?
    ${collectorNotifSvc.getPromiseJoinSql('cp')}
    WHERE ${collectorWhere}
  `).get(periodYm, periodYm, periodYm, periodYm, periodYm, periodYm, periodYm, periodYm, todayDay, periodYm, periodYm, todayDay, month, year, month, year, ...collectorParams) || {};

  const summaryMulti = db.prepare(`
    SELECT
      COUNT(1) as multi_customer_count,
      SUM(x.cnt) as multi_invoice_count,
      SUM(x.total_amount) as multi_total
    FROM (
      SELECT i.customer_id, COUNT(1) as cnt, SUM(i.amount) as total_amount
      FROM invoices i
      JOIN customers c ON i.customer_id = c.id
      WHERE i.status='unpaid'
        AND ${collectorWhere}
      GROUP BY i.customer_id
      HAVING COUNT(1) > 1
    ) x
  `).get(...collectorParams) || {};

  const summary = { ...summaryPeriod, ...summaryMulti };

  const customerIds = list.map(c => Number(c?.customer_id || 0)).filter(n => Number.isFinite(n) && n > 0);
  const pendingMap = new Map();
  if (customerIds.length > 0) {
    const placeholders = customerIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT r.*
      FROM collector_payment_requests r
      WHERE r.customer_id IN (${placeholders})
      ORDER BY r.id DESC
    `).all(...customerIds);
    for (const r of rows) {
      const cid = Number(r.customer_id || 0);
      const invId = Number(r.invoice_id || 0);
      if (invId > 0 && !pendingMap.has('inv_' + invId)) pendingMap.set('inv_' + invId, r);
      if (cid > 0 && !pendingMap.has('cust_' + cid)) pendingMap.set('cust_' + cid, r);
    }
  }

  const myReqs = db.prepare(`
    SELECT r.*, i.period_month, i.period_year, i.amount as invoice_amount, c.name as customer_name, c.phone as customer_phone
    FROM collector_payment_requests r
    JOIN invoices i ON i.id = r.invoice_id
    JOIN customers c ON c.id = r.customer_id
    WHERE r.collector_id = ?
    ORDER BY r.id DESC
    LIMIT 60
  `).all(collectorId);

  const todayCollected = db.prepare(`
    SELECT
      COALESCE(SUM(amount), 0) as total,
      COUNT(1) as count
    FROM collector_payment_requests
    WHERE collector_id = ?
      AND status = 'approved'
      AND DATE(created_at) = DATE('now', 'localtime')
  `).get(collectorId) || { total: 0, count: 0 };

  const todayAttendance = attendanceSvc.getTodayAttendance('collector', collectorId);

  // Load collector settlements (setoran kas ke kantor)
  let mySettlements = [];
  let kasDiTangan = Number(todayCollected.total || 0);
  try {
    mySettlements = db.prepare(`
      SELECT * FROM collector_settlements
      WHERE collector_id = ?
      ORDER BY id DESC
      LIMIT 30
    `).all(collectorId);

    const approvedSettlements = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) as total
      FROM collector_settlements
      WHERE collector_id = ? AND status = 'approved' AND DATE(created_at) = DATE('now', 'localtime')
    `).get(collectorId)?.total || 0;

    kasDiTangan = Math.max(0, kasDiTangan - Number(approvedSettlements));
  } catch (errSet) {
    logger.warn('Failed to load collector settlements: ' + errSet.message);
  }

  // Get all customers with valid coordinates for the interactive field routing map
  // Load latest promise for each customer in selected month/year
  let latestPromises = new Map();
  try {
    const pRows = db.prepare(`
      SELECT customer_id, promised_day, note, created_at
      FROM collector_promises
      WHERE id IN (
        SELECT MAX(id) FROM collector_promises
        WHERE period_month = ? AND period_year = ?
        GROUP BY customer_id
      )
    `).all(month, year);
    pRows.forEach(p => {
      latestPromises.set(p.customer_id, p);
    });
  } catch (eP) {}

  let mapTargets = [];
  try {
    mapTargets = db.prepare(`
      SELECT c.id as customer_id,
             c.name as customer_name,
             c.phone as customer_phone,
             c.address as customer_address,
             c.area as customer_area,
             c.pppoe_username,
             c.status as customer_status,
             c.isolate_day,
             COALESCE(cp.promised_day, c.billing_day, c.isolate_day) as billing_day,
             COALESCE(NULLIF(TRIM(c.lat), ''), NULLIF(TRIM(odp.lat), '')) as lat,
             COALESCE(NULLIF(TRIM(c.lng), ''), NULLIF(TRIM(odp.lng), '')) as lng,
             p.name as package_name,
             p.price as package_price,
             i.id as invoice_id,
             i.status as invoice_status,
             COALESCE(i.amount, p.price, 0) as invoice_amount,
             (i.id IS NULL AND ${deferredSql}) as is_new_install,
             i.period_month,
             i.period_year
      FROM customers c
      LEFT JOIN packages p ON c.package_id = p.id
      LEFT JOIN odps odp ON c.odp_id = odp.id
      LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
      ${collectorNotifSvc.getPromiseJoinSql('cp')}
      WHERE ${collectorWhere}
        AND (
          (c.lat IS NOT NULL AND length(trim(c.lat)) > 0)
          OR (odp.lat IS NOT NULL AND length(trim(odp.lat)) > 0)
        )
      ORDER BY c.name ASC
    `).all(periodYm, periodYm, month, year, month, year, ...collectorParams);
  } catch (errMap) {
    logger.warn('Failed to load map targets: ' + errMap.message);
  }

  const savedAutoBillingMsg = String(db.getAppSetting('whatsapp_auto_billing_message', '') || '').trim();
  const defaultCollectorBcTemplate =
    `Yth. *{{nama}}*,\n` +
    `Tagihan layanan internet Anda memasuki *jatuh tempo hari ini*:\n\n` +
    `• *Paket:* {{paket}}\n` +
    `• *Periode:* {{rincian}}\n` +
    `• *Total:* *Rp {{tagihan}}*\n\n` +
    `Petugas penagihan kami akan berkunjung hari ini untuk pengambilan pembayaran. Jika ingin membayar via *transfer*, silakan balas pesan ini.\n\n` +
    `*Bionfiber Network*\n` +
    `_PT. Data Buana Nusantara_`;

  res.render('collector/dashboard', {
    title: 'Dashboard Kolektor',
    company: company(),
    month,
    year,
    status,
    search,
    scope,
    todayDay,
    summary,
    todayCollected,
    kasDiTangan,
    mySettlements,
    todayAttendance,
    invoices: list,
    latestPromises,
    pendingMap,
    myReqs,
    mapTargets,
    collectorAreaList,
    collectorBcTemplate: savedAutoBillingMsg || defaultCollectorBcTemplate,
    msg: flashMsg(req)
  });
});

// Submit Serah Terima / Setor Kas ke Kantor
router.post('/settle-cash', requireCollectorSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const amount = parseInt(String(req.body.amount || '').replace(/\D/g, ''), 10);
    const method = String(req.body.method || 'cash').trim();
    const note = String(req.body.note || '').trim();

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('Nominal setoran kas harus lebih besar dari 0');
    }

    db.prepare(`
      INSERT INTO collector_settlements (collector_id, amount, method, note, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', (NOW_LOCAL()))
    `).run(collectorId, amount, method, note);

    req.session._msg = {
      type: 'success',
      text: `Pengajuan setor kas sebesar Rp ${amount.toLocaleString('id-ID')} berhasil dikirim dan menunggu verifikasi admin/kasir kantor.`
    };
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal mengajukan setor kas: ' + (e.message || String(e)) };
  }
  res.redirect('/collector#screenTabSetoran');
});

// Submit Janji Bayar / Reschedule Kunjungan Kolektor (HANYA SEMENTARA untuk bulan berjalan/terpilih)
router.post('/promise', requireCollectorSession, express.urlencoded({ extended: true }), (req, res) => {
  try {
    const customerId = Number(req.body.customer_id || 0);
    const promisedDay = Number(req.body.promised_day || 0);
    const note = String(req.body.note || '').trim();
    const collectorId = Number(req.session.collectorId || 0);
    const nowParts = collectorNotifSvc.getJakartaNowParts();
    const periodMonth = Math.max(1, Math.min(12, parseInt(req.body.period_month || nowParts.month, 10) || nowParts.month));
    const periodYear = Math.max(2020, Math.min(2100, parseInt(req.body.period_year || nowParts.year, 10) || nowParts.year));

    if (!customerId || customerId <= 0) throw new Error('ID Pelanggan tidak valid');
    if (!promisedDay || promisedDay < 1 || promisedDay > 31) throw new Error('Tanggal janji bayar harus antara 1 s/d 31');

    const cust = db.prepare('SELECT id, name, billing_day, isolate_day FROM customers WHERE id = ?').get(customerId);
    if (!cust) throw new Error('Pelanggan tidak ditemukan');

    const origDay = cust.billing_day || cust.isolate_day || null;

    collectorNotifSvc.ensureCollectorPromisesTable();

    db.prepare(`
      INSERT INTO collector_promises (customer_id, collector_id, original_day, promised_day, period_month, period_year, note)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(customerId, collectorId, origDay, promisedDay, periodMonth, periodYear, note);

    // Catat ke catatan pelanggan secara ringkas untuk riwayat admin (tanpa mengubah billing_day permanen)
    if (note) {
      const nowStr = new Date().toLocaleDateString('id-ID', { day: 'numeric', month: 'short' });
      const appendNote = `[Janji Bayar ${periodMonth}/${periodYear}: Tgl ${promisedDay} (${nowStr}) - ${note}]`;
      db.prepare(`
        UPDATE customers
        SET notes = CASE WHEN notes IS NULL OR notes = '' THEN ? ELSE notes || ' ' || ? END
        WHERE id = ?
      `).run(appendNote, appendNote, customerId);
    }

    req.session._msg = {
      type: 'success',
      text: `Janji bayar ${cust.name} bulan ${periodMonth}/${periodYear} digeser sementara ke tanggal ${promisedDay} (bulan depan kembali ke jadwal rutin).${note ? ' (' + note + ')' : ''}`
    };
  } catch (err) {
    req.session._msg = { type: 'error', text: 'Gagal mengatur janji bayar: ' + err.message };
  }
  res.redirect('back');
});

// Change Password for Collector
router.post('/change-password', requireCollectorSession, express.urlencoded({ extended: true }), express.json(), (req, res) => {
  const isAjax = req.xhr || req.headers.accept?.indexOf('json') > -1 || req.headers['content-type']?.indexOf('json') > -1;
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const oldPass = String(req.body.old_password || '').trim();
    const newPass = String(req.body.new_password || '').trim();
    const confirmPass = String(req.body.confirm_password || '').trim();

    if (!collectorId) throw new Error('Sesi kolektor tidak valid.');
    if (!oldPass) throw new Error('Password saat ini wajib diisi.');
    if (!newPass) throw new Error('Password baru wajib diisi.');
    if (newPass.length < 4) throw new Error('Password baru minimal 4 karakter.');
    if (newPass !== confirmPass) throw new Error('Konfirmasi password baru tidak cocok.');

    const col = db.prepare('SELECT password FROM collectors WHERE id = ?').get(collectorId);
    if (!col) throw new Error('Data kolektor tidak ditemukan.');
    if (col.password !== oldPass) throw new Error('Password saat ini salah.');

    db.prepare('UPDATE collectors SET password = ? WHERE id = ?').run(newPass, collectorId);

    if (isAjax) {
      return res.json({ success: true, message: 'Password Anda berhasil diperbarui.' });
    }
    req.session._msg = { type: 'success', text: 'Password berhasil diubah!' };
    res.redirect('back');
  } catch (err) {
    if (isAjax) {
      return res.status(400).json({ success: false, message: err.message });
    }
    req.session._msg = { type: 'error', text: 'Gagal mengubah password: ' + err.message };
    res.redirect('back');
  }
});

// Update Profile (Name) for Collector
router.post('/update-profile', requireCollectorSession, express.urlencoded({ extended: true }), express.json(), (req, res) => {
  const isAjax = req.xhr || req.headers.accept?.indexOf('json') > -1 || req.headers['content-type']?.indexOf('json') > -1;
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const newName = String(req.body.name || '').trim();

    if (!collectorId) throw new Error('Sesi kolektor tidak valid.');
    if (!newName) throw new Error('Nama lengkap tidak boleh kosong.');
    if (newName.length < 2) throw new Error('Nama minimal 2 karakter.');

    db.prepare('UPDATE collectors SET name = ? WHERE id = ?').run(newName, collectorId);
    req.session.collectorName = newName;

    if (isAjax) {
      return res.json({ success: true, message: 'Nama profil berhasil disimpan.', name: newName });
    }
    req.session._msg = { type: 'success', text: 'Profil berhasil diperbarui!' };
    res.redirect('back');
  } catch (err) {
    if (isAjax) {
      return res.status(400).json({ success: false, message: err.message });
    }
    req.session._msg = { type: 'error', text: 'Gagal memperbarui profil: ' + err.message };
    res.redirect('back');
  }
});

router.post('/payment-request', requireCollectorSession, express.urlencoded({ extended: true }), async (req, res) => {
  try {
    let invoiceId = Number(req.body.invoice_id || 0);
    const customerId = Number(req.body.customer_id || 0);
    const m = Number(req.body.month || (new Date().getMonth() + 1));
    const y = Number(req.body.year || new Date().getFullYear());
    const note = String(req.body.note || '').trim();

    // If invoice doesn't exist yet, auto generate invoice on-the-fly!
    if ((!invoiceId || invoiceId <= 0) && customerId > 0) {
      const genResult = billingSvc.generateInvoiceForCustomer(customerId, m, y);
      invoiceId = Number(genResult.invoiceId || 0);
    }

    if (!Number.isFinite(invoiceId) || invoiceId <= 0) throw new Error('Tagihan / Invoice tidak valid');

    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) throw new Error('Tagihan tidak ditemukan');
    if (String(inv.status || '').toLowerCase() === 'paid') throw new Error('Tagihan sudah lunas');

    const existingPending = db.prepare(`
      SELECT id FROM collector_payment_requests
      WHERE invoice_id = ? AND status = 'pending'
      ORDER BY id DESC LIMIT 1
    `).get(invoiceId);
    if (existingPending) throw new Error('Tagihan ini sudah pernah diajukan dan masih menunggu approval');

    const collectorId = Number(req.session.collectorId || 0);
    const amount = Math.max(0, Number(inv.amount || 0) || 0);
    if (amount <= 0) throw new Error('Nominal tagihan tidak valid');

    // Check if auto-approve is enabled for this collector
    const collector = db.prepare('SELECT auto_approve FROM collectors WHERE id = ?').get(collectorId);
    const autoApproveEnabled = collector && collector.auto_approve === 1;

    if (autoApproveEnabled) {
      // Auto-approve: directly mark invoice as paid
      const collectorName = String(req.session.collectorName || '').trim();
      const collectorUsername = String(req.session.collectorUsername || '').trim();
      const collectorLabel = `Kolektor ${collectorName}${collectorUsername ? ` (@${collectorUsername})` : ''}`;
      
      const notesParts = [
        'Via Kolektor',
        collectorLabel,
        'Auto-Approved (Kolektor Setting Aktif)'
      ];
      if (note) notesParts.push(note);
      const notes = notesParts.join(' | ');

      // Mark invoice as paid
      billingSvc.markAsPaid(invoiceId, collectorLabel, notes);

      // Insert request with approved status
      db.prepare(`
        INSERT INTO collector_payment_requests (collector_id, invoice_id, customer_id, amount, note, status, decided_by_role, decided_by_name, decided_note, decided_at)
        VALUES (?, ?, ?, ?, ?, 'approved', 'system', 'Auto-Approve', 'Otomatis disetujui (kolektor setting aktif)', (NOW_LOCAL()))
      `).run(collectorId, invoiceId, Number(inv.customer_id || 0), amount, note);

      // Auto-unisolate if customer status is currently suspended and NO MORE unpaid invoices remain
      const customer = customerSvc.getCustomerById(inv.customer_id);
      let unisolatedText = '';
      if (customer && customer.status === 'suspended') {
        const unpaidCount = db.prepare("SELECT COUNT(*) as cnt FROM invoices WHERE customer_id=? AND status='unpaid'").get(inv.customer_id)?.cnt || 0;
        if (unpaidCount === 0) {
          try {
            await customerSvc.activateCustomer(customer.id);
            unisolatedText = ' dan layanan pelanggan di-unisolate';
            logger.info(`[Collector Auto-Approve] Customer ${customer.id} (${customer.name}) auto-unisolated on payment.`);
          } catch (actErr) {
            logger.error(`[Collector Auto-Approve] Failed to auto-activate customer ${customer.id}:`, actErr);
          }
        } else {
          logger.info(`[Collector Auto-Approve] Customer ${customer.id} (${customer.name}) remains suspended because ${unpaidCount} unpaid invoice(s) still exist.`);
        }
      }

      // Send WhatsApp notification to customer (hanya jika notifikasi pembayaran lunas diaktifkan)
      const allSettings = getSettings();
      if (customer && customer.phone && whatsappService.isPaymentNotifEnabled(allSettings)) {
        const appUrl = (allSettings.public_base_url || '').replace(/\/$/, '');
        const portalUrl = appUrl ? `${appUrl}/customer` : '';
        const template = db.getAppSetting('whatsapp_payment_success_message', '');

        const msg = whatsappService.formatPaymentSuccessMessage({
          customerName: customer.name,
          invoiceId: inv.id,
          customerUsername: customer.pppoe_username || customer.id || '-',
          packageName: customer.package_name || '-',
          periodMonth: inv.period_month,
          periodYear: inv.period_year,
          amount: inv.amount,
          paymentMethod: collectorLabel || 'Kolektor / Lapangan',
          paidAt: new Date(),
          companyName: allSettings.company_header || 'ALIJAYA NET',
          companyPhone: allSettings.company_phone || '',
          portalUrl,
          customTemplate: template
        });

        try {
          const { sendWA, whatsappStatus } = await import('../services/whatsappBot.mjs');
          if (whatsappStatus && whatsappStatus.connection === 'open') {
            await sendWA(customer.phone, msg);
          }
        } catch (e) {
          logger.error('Failed to send WA notification for auto-approved collector payment:', e);
        }
      }

      req.session._msg = { type: 'success', text: `Pembayaran berhasil diproses, tagihan lunas${unisolatedText}. <a href="/collector/invoice/${invoiceId}/print-thermal" target="_blank" class="btn btn-sm btn-dark ms-2 fw-bold"><i class="bi bi-printer"></i> Cetak Struk (Bluetooth Thermal)</a>` };
    } else {
      // Manual approval: insert as pending
      db.prepare(`
        INSERT INTO collector_payment_requests (collector_id, invoice_id, customer_id, amount, note, status)
        VALUES (?, ?, ?, ?, ?, 'pending')
      `).run(collectorId, invoiceId, Number(inv.customer_id || 0), amount, note);

      req.session._msg = { type: 'success', text: 'Berhasil. Status pembayaran menunggu approval Admin/Kasir.' };
    }
  } catch (e) {
    req.session._msg = { type: 'error', text: 'Gagal: ' + (e.message || String(e)) };
  }
  const qs = new URLSearchParams();
  if (req.body.month) qs.set('month', String(req.body.month));
  if (req.body.year) qs.set('year', String(req.body.year));
  if (req.body.status) qs.set('status', String(req.body.status));
  if (req.body.search) qs.set('search', String(req.body.search));
  const suffix = qs.toString() ? ('?' + qs.toString()) : '';
  res.redirect('/collector' + suffix);
});

// ─── INVOICE PDF DOWNLOAD ROUTE (UNTUK PETUGAS KOLEKTOR / BILLING) ──────────
router.get('/invoice/:id/pdf', requireCollectorSession, async (req, res) => {
  try {
    const invoiceId = Number(req.params.id || 0);
    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) return res.status(404).send('Invoice tidak ditemukan');

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);
    const safeName = (customer.name || 'Pelanggan').replace(/[^a-zA-Z0-9]/g, '_');
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}_${safeName}.pdf`;
    const disposition = (req.query.download === '1' || req.query.download === 'true') ? 'attachment' : 'inline';
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `${disposition}; filename="${filename}"`,
      'Content-Length': pdfBuffer.length
    });
    return res.send(pdfBuffer);
  } catch (err) {
    return res.status(500).send('Gagal generate PDF invoice: ' + err.message);
  }
});

// ─── KALENDER PENAGIHAN API ROUTE ────────────────────────────────────────────
router.get('/api/calendar', requireCollectorSession, (req, res) => {
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const collectorObj = db.prepare('SELECT id, area FROM collectors WHERE id = ?').get(collectorId);
    const collectorArea = String(collectorObj?.area || req.session.collectorArea || '').trim();
    const data = collectorNotifSvc.getCollectorBillingCalendar(
      { id: collectorId, area: collectorArea },
      { month: req.query.month, year: req.query.year, area: req.query.area }
    );
    return res.json(data);
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message || 'Gagal memuat kalender penagihan' });
  }
});

// ─── THERMAL RECEIPT PRINT ROUTE (58mm/80mm Bluetooth Printer) ───────────────
router.get('/invoice/:id/print-thermal', requireCollectorSession, (req, res) => {
  try {
    const invoiceId = Number(req.params.id || 0);
    const invoice = billingSvc.getInvoiceById(invoiceId);
    if (!invoice) return res.status(404).send('Invoice tidak ditemukan');

    const customer = customerSvc.getCustomerById(invoice.customer_id);
    if (!customer) return res.status(404).send('Data pelanggan tidak ditemukan');
    const settings = getSettings();

    res.render('collector/print_thermal', {
      invoice,
      customer,
      settings,
      company: company(),
      collectorName: req.session.collectorName || 'Kolektor',
      formatDateLocal,
      formatTimeLocal,
      getNowLocal
    });
  } catch (e) {
    res.status(500).send('Error: ' + e.message);
  }
});

// ─── SEND INVOICE PDF VIA WHATSAPP ROUTE ──────────────────────────────────────
router.post('/invoice/:id/send-pdf-wa', requireCollectorSession, async (req, res) => {
  try {
    const invoiceId = Number(req.params.id || 0);
    const inv = billingSvc.getInvoiceById(invoiceId);
    if (!inv) return res.json({ success: false, message: 'Invoice tidak ditemukan' });

    const customer = customerSvc.getCustomerById(inv.customer_id);
    if (!customer || !customer.phone) return res.json({ success: false, message: 'Nomor HP pelanggan tidak valid' });

    const settings = getSettings();
    const pdfBuffer = await pdfSvc.generateInvoicePdfBuffer(inv, customer, settings);
    const filename = `Invoice_INV-${String(inv.id).padStart(4, '0')}.pdf`;
    const caption = `🧾 *FAKTUR / INVOICE LUNAS*\n\nYth. Bpk/Ibu *${customer.name}*,\nBerikut kami lampirkan dokumen Invoice LUNAS periode ${inv.period_month}/${inv.period_year}.\n\nTerima kasih atas pembayaran Anda.`;

    const waBot = await import('../services/whatsappBot.mjs');
    const result = await waBot.sendWADocument(customer.phone, pdfBuffer, filename, caption);
    if (result && result.success) {
      return res.json({ success: true, message: 'Dokumen Invoice PDF berhasil dikirim via WhatsApp ke pelanggan!' });
    } else {
      return res.json({ success: false, message: result?.message || 'Gagal mengirim WA PDF' });
    }
  } catch (e) {
    return res.json({ success: false, message: 'Error: ' + e.message });
  }
});

// ─── COLLECTOR WHATSAPP BROADCAST (TAGIHAN HARI INI / AREA KOLEKTOR) ─────────
if (!global.collectorBroadcastJobs) {
  global.collectorBroadcastJobs = new Map();
}

async function checkCollectorWaGatewayReady() {
  const waEnabled = Boolean(getSetting('whatsapp_enabled', false));
  if (!waEnabled) {
    return { ready: false, gatewayType: 'off', reason: 'WhatsApp Gateway belum diaktifkan oleh Admin.' };
  }
  const billingAllowed = Boolean(getSetting('whatsapp_billing_to_customer_enabled', true));
  if (!billingAllowed) {
    return { ready: false, gatewayType: getSetting('wa_gateway_type', 'baileys'), reason: 'Pengiriman tagihan WA ke pelanggan sedang dinonaktifkan oleh Admin.' };
  }
  const gatewayType = String(getSetting('wa_gateway_type', 'baileys') || 'baileys').toLowerCase();
  if (gatewayType === 'fonnte') {
    const tok = String(getSetting('fonnte_token', '') || '').trim();
    return tok
      ? { ready: true, gatewayType }
      : { ready: false, gatewayType, reason: 'Token Fonnte belum diisi di Pengaturan WhatsApp Admin.' };
  }
  if (gatewayType === 'meta') {
    const pid = String(getSetting('meta_phone_number_id', '') || '').trim();
    const tok = String(getSetting('meta_access_token', '') || '').trim();
    return (pid && tok)
      ? { ready: true, gatewayType }
      : { ready: false, gatewayType, reason: 'Kredensial Meta API belum lengkap di Pengaturan WhatsApp Admin.' };
  }
  try {
    const { whatsappStatus } = await import('../services/whatsappBot.mjs');
    if (whatsappStatus && whatsappStatus.connection === 'open') {
      return { ready: true, gatewayType: 'baileys' };
    }
    return { ready: false, gatewayType: 'baileys', reason: 'Bot WhatsApp (Baileys) belum terhubung / scan QR di panel Admin.' };
  } catch (e) {
    return { ready: false, gatewayType: 'baileys', reason: 'Bot WhatsApp tidak tersedia: ' + (e.message || e) };
  }
}

router.get('/api/broadcast/preview', requireCollectorApi, async (req, res) => {
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const collector = db.prepare('SELECT id, name, username, area FROM collectors WHERE id = ?').get(collectorId);
    if (!collector) return res.status(404).json({ ok: false, message: 'Kolektor tidak ditemukan.' });

    const scope = String(req.query.scope || 'today').trim();
    const areaFilter = String(req.query.area || '').trim();
    const month = req.query.month ? Number(req.query.month) : undefined;
    const year = req.query.year ? Number(req.query.year) : undefined;

    const result = collectorNotifSvc.getCollectorBroadcastTargets(collector, { month, year, scope, areaFilter });
    const gw = await checkCollectorWaGatewayReady();
    const job = global.collectorBroadcastJobs.get(collectorId) || null;

    return res.json({
      ok: true,
      count: result.targets.length,
      scope: result.scope,
      month: result.month,
      year: result.year,
      todayDay: result.todayDay,
      gatewayReady: gw.ready,
      gatewayType: gw.gatewayType,
      gatewayReason: gw.reason || '',
      activeJob: job && job.active ? job : null,
      sample: result.targets.slice(0, 5).map(t => ({
        name: t.customer_name,
        phone: t.customer_phone,
        amount: t.amount
      }))
    });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
});

router.post('/api/broadcast/start', requireCollectorApi, express.json(), express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const collectorId = Number(req.session.collectorId || 0);
    const collector = db.prepare('SELECT id, name, username, area FROM collectors WHERE id = ?').get(collectorId);
    if (!collector) return res.status(404).json({ ok: false, message: 'Kolektor tidak ditemukan.' });

    const existing = global.collectorBroadcastJobs.get(collectorId);
    if (existing && existing.active) {
      return res.status(409).json({ ok: false, message: 'Broadcast Anda masih berjalan. Silakan tunggu selesai atau hentikan dulu.' });
    }

    const gw = await checkCollectorWaGatewayReady();
    if (!gw.ready) {
      return res.status(400).json({ ok: false, message: gw.reason || 'WhatsApp Gateway belum siap.' });
    }

    const rawMsg = String(req.body?.message || '').trim();
    if (!rawMsg) return res.status(400).json({ ok: false, message: 'Isi pesan broadcast tidak boleh kosong.' });

    const scope = String(req.body?.scope || 'today').trim();
    const areaFilter = String(req.body?.area || '').trim();
    const month = req.body?.month ? Number(req.body.month) : undefined;
    const year = req.body?.year ? Number(req.body.year) : undefined;
    const delaySecRaw = parseInt(req.body?.delay, 10);
    const defaultDelay = parseInt(getSetting('whatsapp_broadcast_delay', 4), 10) || 4;
    const delaySec = (Number.isFinite(delaySecRaw) && delaySecRaw >= 2 && delaySecRaw <= 60) ? delaySecRaw : Math.max(2, defaultDelay);

    const { targets, month: resMonth, year: resYear } = collectorNotifSvc.getCollectorBroadcastTargets(collector, { month, year, scope, areaFilter });
    if (targets.length === 0) {
      return res.status(400).json({ ok: false, message: 'Tidak ada pelanggan dengan nomor HP valid pada filter yang dipilih.' });
    }

    const monthNames = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
    const periodLabel = `${monthNames[resMonth - 1] || resMonth} ${resYear}`;
    const compName = company();
    const colName = collector.name || collector.username || 'Kolektor';

    const jobState = {
      active: true,
      stopped: false,
      total: targets.length,
      sent: 0,
      failed: 0,
      lastRecipient: '',
      lastError: '',
      scope,
      startedAt: new Date().toISOString(),
      finishedAt: null
    };
    global.collectorBroadcastJobs.set(collectorId, jobState);

    (async () => {
      let parseSpintaxFn = null;
      try {
        const botMod = await import('../services/whatsappBot.mjs');
        if (typeof botMod.parseSpintax === 'function') parseSpintaxFn = botMod.parseSpintax;
      } catch (_) {}

      const batchSize = 15;
      const batchPauseMs = 45000;
      let batchCounter = 0;

      for (let i = 0; i < targets.length; i++) {
        if (jobState.stopped) break;

        const t = targets[i];
        jobState.lastRecipient = t.customer_name;

        const waitMs = (delaySec * 1000) + Math.floor(Math.random() * 1500);
        await new Promise(r => setTimeout(r, waitMs));
        if (jobState.stopped) break;

        const unpaidInvs = billingSvc.getUnpaidInvoicesByCustomerId(t.customer_id);
        const totalAmount = unpaidInvs.length > 0
          ? unpaidInvs.reduce((s, inv) => s + (Number(inv.amount) || 0), 0)
          : Number(t.amount || 0);
        const rincianText = unpaidInvs.length > 0
          ? unpaidInvs.map(inv => `${monthNames[Number(inv.period_month) - 1] || inv.period_month} ${inv.period_year}`).join(', ')
          : periodLabel;
        const globalDueDay = Number(getSetting('due_date_day', 20) || 20);
        const explicitUrl = String(getSetting('public_base_url', '') || '').trim();
        const portalLink = explicitUrl ? `${explicitUrl.replace(/\/+$/, '')}/customer/login` : '';

        let text = rawMsg
          .replace(/\{\{nama\}\}/gi, t.customer_name || 'Pelanggan')
          .replace(/\{\{tagihan\}\}/gi, totalAmount.toLocaleString('id-ID'))
          .replace(/\{\{paket\}\}/gi, t.package_name || 'Internet')
          .replace(/\{\{periode\}\}/gi, rincianText)
          .replace(/\{\{rincian\}\}/gi, rincianText)
          .replace(/\{\{perusahaan\}\}/gi, compName)
          .replace(/\{\{kolektor\}\}/gi, colName)
          .replace(/\{\{area\}\}/gi, t.customer_area || '-')
          .replace(/\{\{tempo\}\}/gi, t.billing_day ? ('Tgl ' + t.billing_day) : ('Tgl ' + globalDueDay))
          .replace(/\{\{jatuh_tempo\}\}/gi, String(globalDueDay))
          .replace(/\{\{tgl_tagih\}\}/gi, String(t.billing_day || globalDueDay))
          .replace(/\{\{link\}\}/gi, portalLink);

        if (parseSpintaxFn) {
          text = parseSpintaxFn(text);
        }

        try {
          const ok = await whatsappService.sendWhatsAppMessage(t.customer_phone, text);
          if (ok === false) throw new Error('Pengiriman ditolak oleh gateway WhatsApp');
          jobState.sent++;
          batchCounter++;
          if (batchCounter >= batchSize && i < targets.length - 1 && !jobState.stopped) {
            batchCounter = 0;
            await new Promise(r => setTimeout(r, batchPauseMs));
          }
        } catch (sendErr) {
          jobState.failed++;
          jobState.lastError = sendErr.message || String(sendErr);
          logger.warn(`[CollectorBroadcast] Gagal kirim ke ${t.customer_name} (${t.customer_phone}): ${jobState.lastError}`);
        }
      }

      jobState.active = false;
      jobState.finishedAt = new Date().toISOString();
      logger.info(`[CollectorBroadcast] Kolektor ${colName} selesai (${scope}): terkirim=${jobState.sent}, gagal=${jobState.failed}, total=${jobState.total}`);
    })();

    return res.json({ ok: true, total: targets.length, scope });
  } catch (e) {
    return res.status(500).json({ ok: false, message: e.message });
  }
});

router.get('/api/broadcast/status', requireCollectorApi, (req, res) => {
  const collectorId = Number(req.session.collectorId || 0);
  const job = global.collectorBroadcastJobs.get(collectorId) || {
    active: false, stopped: false, total: 0, sent: 0, failed: 0, lastRecipient: '', lastError: '', finishedAt: null
  };
  return res.json({ ok: true, job });
});

router.post('/api/broadcast/stop', requireCollectorApi, (req, res) => {
  const collectorId = Number(req.session.collectorId || 0);
  const job = global.collectorBroadcastJobs.get(collectorId);
  if (job && job.active) {
    job.stopped = true;
  }
  return res.json({ ok: true });
});

module.exports = router;
