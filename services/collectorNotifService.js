const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');

let _promisesTableReady = false;
function ensureCollectorPromisesTable() {
  if (_promisesTableReady) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS collector_promises (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id INTEGER NOT NULL,
        collector_id INTEGER NOT NULL,
        original_day INTEGER,
        promised_day INTEGER NOT NULL,
        period_month INTEGER,
        period_year INTEGER,
        note TEXT,
        created_at DATETIME DEFAULT (DATETIME('now', 'localtime'))
      )
    `);
    const cols = db.prepare('PRAGMA table_info(collector_promises)').all().map(c => c.name);
    if (!cols.includes('period_month')) {
      db.exec('ALTER TABLE collector_promises ADD COLUMN period_month INTEGER');
    }
    if (!cols.includes('period_year')) {
      db.exec('ALTER TABLE collector_promises ADD COLUMN period_year INTEGER');
    }
    _promisesTableReady = true;
  } catch (e) {
    logger.warn('[CollectorPromise] Gagal inisialisasi tabel collector_promises: ' + e.message);
  }
}

function getPromiseJoinSql(alias = 'cp') {
  return `
    LEFT JOIN (
      SELECT cp1.customer_id, cp1.promised_day, cp1.note, cp1.created_at
      FROM collector_promises cp1
      INNER JOIN (
        SELECT customer_id, MAX(id) as max_id
        FROM collector_promises
        WHERE period_month = ? AND period_year = ?
        GROUP BY customer_id
      ) cp2 ON cp1.id = cp2.max_id
    ) ${alias} ON ${alias}.customer_id = c.id
  `;
}

const DEFAULT_COLLECTOR_NOTIF_TEMPLATE =
  `Halo *{{nama}}*,\n` +
  `Ringkasan penagihan hari ini (*{{tanggal}}*):\n\n` +
  `• Jadwal tagih hari ini: *{{jumlah_hari_ini}} pelanggan* ({{total_hari_ini}})\n` +
  `• Menunggak / dobel tagihan: *{{jumlah_dobel}} pelanggan* ({{total_dobel}})\n\n` +
  `Silakan cek aplikasi untuk detailnya.`;

function getJakartaNowParts(dateInput = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = fmt.formatToParts(dateInput).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour === '24' ? '0' : parts.hour);
  const minute = Number(parts.minute);
  return {
    year,
    month,
    day,
    hour,
    minute,
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    displayDate: `${parts.day}/${parts.month}/${parts.year}`
  };
}

function parseCollectorAreas(collectorArea) {
  const raw = String(collectorArea || '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map(s => String(s || '').trim()).filter(Boolean);
      }
    } catch (_) {}
  }
  return raw.split(/[,;|]/).map(s => s.trim()).filter(Boolean);
}

function buildCollectorWhereClause(collectorId, collectorArea) {
  const areas = parseCollectorAreas(collectorArea);
  if (areas.length === 1) {
    return {
      where: '(c.collector_id = ? OR ((c.collector_id IS NULL OR c.collector_id = 0) AND LOWER(TRIM(c.area)) = LOWER(TRIM(?))))',
      params: [collectorId, areas[0]]
    };
  }
  if (areas.length > 1) {
    const placeholders = areas.map(() => 'LOWER(TRIM(?))').join(',');
    return {
      where: `(c.collector_id = ? OR ((c.collector_id IS NULL OR c.collector_id = 0) AND LOWER(TRIM(c.area)) IN (${placeholders})))`,
      params: [collectorId, ...areas]
    };
  }
  return {
    where: '(c.collector_id = ? OR c.collector_id IS NULL OR c.collector_id = 0)',
    params: [collectorId]
  };
}

function getDeferredOrNewInstallSql(alias = 'c') {
  return `(CASE WHEN ${alias}.billing_start_month IS NOT NULL AND length(trim(${alias}.billing_start_month)) >= 7 THEN substr(trim(${alias}.billing_start_month), 1, 7) > ? ELSE (${alias}.install_date IS NOT NULL AND length(trim(${alias}.install_date)) >= 7 AND strftime('%Y-%m', ${alias}.install_date) >= ?) END)`;
}

function getCollectorDailyStats(collector, nowParts = getJakartaNowParts()) {
  ensureCollectorPromisesTable();
  const { year, month, day } = nowParts;
  const periodYm = `${year}-${String(month).padStart(2, '0')}`;
  const periodYmNum = year * 100 + month;
  const { where, params } = buildCollectorWhereClause(Number(collector.id), collector.area);
  const deferredSql = getDeferredOrNewInstallSql('c');

  const periodRow = db.prepare(`
    SELECT
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day)=? THEN 1 ELSE 0 END) as today_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day)=? THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as today_total,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) THEN 1 ELSE 0 END) as unpaid_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT ${deferredSql})) THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as unpaid_total
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    ${getPromiseJoinSql('cp')}
    WHERE ${where}
  `).get(periodYm, periodYm, day, periodYm, periodYm, day, periodYm, periodYm, periodYm, periodYm, month, year, month, year, ...params) || {};

  // Hitung pelanggan menunggak (invoice bulan sebelumnya belum lunas ATAU memiliki >1 invoice unpaid / dobel tagihan)
  const arrearsRows = db.prepare(`
    SELECT i.customer_id, COUNT(1) as inv_cnt, SUM(COALESCE(i.amount, 0)) as inv_sum,
           MIN(i.period_year * 100 + i.period_month) as oldest_ym
    FROM invoices i
    JOIN customers c ON i.customer_id = c.id
    WHERE i.status = 'unpaid'
      AND ${where}
    GROUP BY i.customer_id
    HAVING COUNT(1) > 1 OR MIN(i.period_year * 100 + i.period_month) < ?
  `).all(...params, periodYmNum);

  const multiCount = arrearsRows.length;
  const multiTotal = arrearsRows.reduce((s, r) => s + (Number(r.inv_sum) || 0), 0);

  return {
    today_count: Number(periodRow.today_count || 0),
    today_total: Number(periodRow.today_total || 0),
    unpaid_count: Number(periodRow.unpaid_count || 0),
    unpaid_total: Number(periodRow.unpaid_total || 0),
    multi_count: multiCount,
    multi_total: multiTotal
  };
}

function formatRupiah(num) {
  return 'Rp ' + Number(num || 0).toLocaleString('id-ID');
}

function formatCollectorMessage(template, collector, stats, nowParts) {
  const tpl = String(template || DEFAULT_COLLECTOR_NOTIF_TEMPLATE);
  return tpl
    .replace(/\{\{nama\}\}/g, String(collector.name || collector.username || 'Petugas'))
    .replace(/\{\{area\}\}/g, String(collector.area || '-'))
    .replace(/\{\{tanggal\}\}/g, nowParts.displayDate)
    .replace(/\{\{jumlah_hari_ini\}\}/g, String(stats.today_count))
    .replace(/\{\{total_hari_ini\}\}/g, formatRupiah(stats.today_total))
    .replace(/\{\{jumlah_dobel\}\}/g, String(stats.multi_count))
    .replace(/\{\{jumlah_menunggak\}\}/g, String(stats.multi_count))
    .replace(/\{\{total_dobel\}\}/g, formatRupiah(stats.multi_total))
    .replace(/\{\{total_menunggak\}\}/g, formatRupiah(stats.multi_total))
    .replace(/\{\{jumlah_unpaid\}\}/g, String(stats.unpaid_count))
    .replace(/\{\{total_unpaid\}\}/g, formatRupiah(stats.unpaid_total));
}

function parseTargetTimeMinutes(timeStr) {
  const m = String(timeStr || '07:00').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return 7 * 60;
  const hh = Math.min(23, Math.max(0, parseInt(m[1], 10)));
  const mm = Math.min(59, Math.max(0, parseInt(m[2], 10)));
  return hh * 60 + mm;
}

/**
 * Kirim notifikasi penagihan harian via WhatsApp ke petugas kolektor.
 * @param {object} options { isTest, collectorId, bypassSchedule, bypassSentGuard }
 */
async function sendDailyCollectorNotifications(options = {}) {
  const isTest = Boolean(options.isTest);
  const bypassSchedule = Boolean(options.bypassSchedule || isTest);
  const bypassSentGuard = Boolean(options.bypassSentGuard || isTest);

  const enabled = getSetting('collector_notif_enabled', true);
  if (!enabled && !isTest) {
    return { ok: true, skipped: true, reason: 'disabled' };
  }
  if (!getSetting('whatsapp_enabled', false)) {
    return { ok: false, skipped: true, reason: 'whatsapp_disabled', message: 'Bot WhatsApp belum diaktifkan di Pengaturan.' };
  }

  const nowParts = getJakartaNowParts();
  const targetTime = String(getSetting('collector_notif_time', '07:00') || '07:00');
  const targetMinutes = parseTargetTimeMinutes(targetTime);
  const currentMinutes = nowParts.hour * 60 + nowParts.minute;

  if (!bypassSchedule && (currentMinutes < targetMinutes || currentMinutes > targetMinutes + 30)) {
    return { ok: true, skipped: true, reason: currentMinutes < targetMinutes ? 'before_scheduled_time' : 'outside_schedule_window' };
  }

  const mode = String(getSetting('collector_notif_mode', 'today_or_multi') || 'today_or_multi');
  const savedTpl = String(getSetting('collector_notif_template', '') || '').trim();
  const customTpl = savedTpl || DEFAULT_COLLECTOR_NOTIF_TEMPLATE;

  let collectorsQuery = 'SELECT * FROM collectors WHERE is_active = 1';
  const queryParams = [];
  if (options.collectorId) {
    collectorsQuery += ' AND id = ?';
    queryParams.push(Number(options.collectorId));
  }
  collectorsQuery += ' ORDER BY id ASC';
  const collectors = db.prepare(collectorsQuery).all(...queryParams);

  if (collectors.length === 0) {
    return { ok: true, sentCount: 0, skippedCount: 0, results: [], message: 'Tidak ada petugas kolektor aktif.' };
  }

  const { sendWA } = await import('./whatsappBot.mjs');
  const results = [];
  let sentCount = 0;
  let skippedCount = 0;

  for (const col of collectors) {
    const phone = String(col.phone || '').trim();
    if (!phone) {
      skippedCount++;
      results.push({ id: col.id, name: col.name, status: 'skipped', reason: 'no_phone' });
      continue;
    }

    if (!bypassSentGuard && String(col.last_collection_notif_date || '') === nowParts.dateStr) {
      skippedCount++;
      results.push({ id: col.id, name: col.name, status: 'skipped', reason: 'already_sent_today' });
      continue;
    }

    const stats = getCollectorDailyStats(col, nowParts);
    let shouldSend = true;
    if (!isTest) {
      if (mode === 'only_today' && stats.today_count <= 0) shouldSend = false;
      else if (mode === 'today_or_multi' && stats.today_count <= 0 && stats.multi_count <= 0) shouldSend = false;
    }

    if (!shouldSend) {
      if (!isTest) {
        db.prepare('UPDATE collectors SET last_collection_notif_date = ? WHERE id = ?').run(nowParts.dateStr, col.id);
      }
      skippedCount++;
      results.push({ id: col.id, name: col.name, status: 'skipped', reason: 'no_due_customers', stats });
      continue;
    }

    const msg = formatCollectorMessage(customTpl, col, stats, nowParts);
    const okSend = await sendWA(phone, msg, { spintax: false });
    if (okSend) {
      sentCount++;
      if (!isTest) {
        db.prepare('UPDATE collectors SET last_collection_notif_date = ? WHERE id = ?').run(nowParts.dateStr, col.id);
      }
      results.push({ id: col.id, name: col.name, phone, status: 'sent', stats, messagePreview: msg });
      logger.info(`[CollectorNotif] Terkirim ke ${col.name} (${phone}): hari_ini=${stats.today_count}, menunggak=${stats.multi_count}`);
    } else {
      skippedCount++;
      results.push({ id: col.id, name: col.name, phone, status: 'failed', reason: 'wa_send_failed', stats });
      logger.warn(`[CollectorNotif] Gagal kirim WA ke ${col.name} (${phone})`);
    }
  }

  return {
    ok: true,
    date: nowParts.dateStr,
    time: nowParts.timeStr,
    sentCount,
    skippedCount,
    results
  };
}

/**
 * Ambil data kalender penagihan bulanan untuk seorang kolektor (dikelompokkan per tanggal 1..daysInMonth).
 * @param {object} collector { id, area }
 * @param {object} options { month, year, area }
 */
function getCollectorBillingCalendar(collector, options = {}) {
  ensureCollectorPromisesTable();
  const nowParts = getJakartaNowParts();
  const month = Math.max(1, Math.min(12, parseInt(options.month || nowParts.month, 10) || nowParts.month));
  const year = Math.max(2020, Math.min(2100, parseInt(options.year || nowParts.year, 10) || nowParts.year));
  const periodYm = `${year}-${String(month).padStart(2, '0')}`;
  const daysInMonth = new Date(year, month, 0).getDate();
  const firstColIndex = (new Date(year, month - 1, 1).getDay() + 6) % 7; // 0 = Senin .. 6 = Minggu

  const collectorId = Number(collector?.id || 0);
  const { where, params } = buildCollectorWhereClause(collectorId, collector?.area || '');

  let areaClause = '';
  const areaParams = [];
  const areaFilter = String(options.area || '').trim();
  if (areaFilter && areaFilter.toLowerCase() !== 'all') {
    areaClause = ' AND LOWER(TRIM(c.area)) = LOWER(TRIM(?))';
    areaParams.push(areaFilter);
  }

  const deferredSql = getDeferredOrNewInstallSql('c');
  const rows = db.prepare(`
    SELECT c.id as customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           c.address as customer_address,
           c.area as customer_area,
           c.pppoe_username,
           c.status as customer_status,
           c.install_date,
           c.billing_start_month,
           c.billing_day,
           c.isolate_day,
           p.name as package_name,
           p.price as package_price,
           i.id as invoice_id,
           i.status as invoice_status,
           COALESCE(i.amount, p.price, 0) as amount,
           (i.id IS NULL AND ${deferredSql}) as is_new_install
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    WHERE ${where}${areaClause}
    ORDER BY COALESCE(c.billing_day, c.isolate_day, 1) ASC, c.name ASC
  `).all(periodYm, periodYm, month, year, ...params, ...areaParams);

  const unpaidAllMap = new Map();
  try {
    const unpaidRows = db.prepare(`
      SELECT i.customer_id, COUNT(1) as cnt, SUM(COALESCE(i.amount, 0)) as total_sum
      FROM invoices i
      JOIN customers c ON i.customer_id = c.id
      WHERE i.status = 'unpaid' AND ${where}${areaClause}
      GROUP BY i.customer_id
    `).all(...params, ...areaParams);
    for (const r of unpaidRows) {
      unpaidAllMap.set(Number(r.customer_id), { count: Number(r.cnt || 0), sum: Number(r.total_sum || 0) });
    }
  } catch (_) {}

  const pendingMap = new Map();
  try {
    const reqRows = db.prepare(`
      SELECT customer_id, invoice_id, status
      FROM collector_payment_requests
      WHERE collector_id = ? AND status = 'pending'
      ORDER BY id DESC
    `).all(collectorId);
    for (const r of reqRows) {
      if (r.invoice_id) pendingMap.set('inv_' + Number(r.invoice_id), r);
      if (r.customer_id) pendingMap.set('cust_' + Number(r.customer_id), r);
    }
  } catch (_) {}

  const promiseMap = new Map();
  try {
    const pRows = db.prepare(`
      SELECT customer_id, promised_day, note
      FROM collector_promises
      WHERE id IN (
        SELECT MAX(id) FROM collector_promises
        WHERE period_month = ? AND period_year = ?
        GROUP BY customer_id
      )
    `).all(month, year);
    for (const p of pRows) promiseMap.set(Number(p.customer_id), p);
  } catch (_) {}

  const days = {};
  for (let d = 1; d <= daysInMonth; d++) {
    days[d] = {
      day: d,
      totalCount: 0,
      unpaidCount: 0,
      unpaidAmount: 0,
      paidCount: 0,
      paidAmount: 0,
      pendingCount: 0,
      multiCount: 0,
      customers: []
    };
  }

  let totalCustomers = 0;
  let totalUnpaidCount = 0;
  let totalUnpaidAmount = 0;
  let totalPaidCount = 0;
  let totalPaidAmount = 0;

  for (const row of rows) {
    const custStatus = String(row.customer_status || 'active').toLowerCase();
    const isFrozenOrClosed = ['frozen', 'disconnected', 'deleted', 'inactive'].includes(custStatus);
    const isPaid = row.invoice_status === 'paid';
    const isNewInstall = Boolean(row.is_new_install) && !row.invoice_id;

    // Abaikan pelanggan libur/nonaktif atau pasang baru bulan berjalan jika tidak punya invoice aktif
    if ((isFrozenOrClosed && !row.invoice_id) || isNewInstall) continue;

    const hasPending = !isPaid && Boolean(
      (row.invoice_id && pendingMap.get('inv_' + Number(row.invoice_id))) ||
      pendingMap.get('cust_' + Number(row.customer_id))
    );
    const isUnpaid = !isPaid && !hasPending;

    const regularDay = Number(row.billing_day || row.isolate_day || 1) || 1;
    const promise = promiseMap.get(Number(row.customer_id)) || null;
    const rawDay = Number((promise && promise.promised_day) || regularDay) || 1;
    const scheduleDay = Math.min(daysInMonth, Math.max(1, rawDay));
    const amount = Number(row.amount || 0);
    const allUnpaid = unpaidAllMap.get(Number(row.customer_id)) || { count: 0, sum: 0 };
    const isMulti = allUnpaid.count > 1;

    const item = {
      customer_id: Number(row.customer_id),
      customer_name: row.customer_name || '-',
      customer_phone: row.customer_phone || '',
      customer_address: row.customer_address || '',
      customer_area: row.customer_area || '',
      customer_status: custStatus,
      package_name: row.package_name || '-',
      invoice_id: row.invoice_id ? Number(row.invoice_id) : null,
      amount,
      unpaid_months_count: allUnpaid.count,
      unpaid_total_sum: allUnpaid.sum,
      schedule_day: scheduleDay,
      regular_day: regularDay,
      is_promised: Boolean(promise),
      billing_state: isPaid ? 'paid' : (hasPending ? 'pending' : 'unpaid'),
      is_isolated: custStatus === 'suspended',
      is_multi: isMulti,
      promise_note: promise ? String(promise.note || '').trim() : '',
      promised_day: promise ? Number(promise.promised_day || 0) : 0
    };

    const bucket = days[scheduleDay];
    bucket.customers.push(item);
    bucket.totalCount++;
    totalCustomers++;

    if (isPaid) {
      bucket.paidCount++;
      bucket.paidAmount += amount;
      totalPaidCount++;
      totalPaidAmount += amount;
    } else if (hasPending) {
      bucket.pendingCount++;
    } else if (isUnpaid) {
      bucket.unpaidCount++;
      bucket.unpaidAmount += amount;
      totalUnpaidCount++;
      totalUnpaidAmount += amount;
    }
    if (isMulti && !isPaid) bucket.multiCount++;
  }

  let activeDaysCount = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    if (days[d].totalCount > 0) activeDaysCount++;
  }

  return {
    ok: true,
    month,
    year,
    todayDay: nowParts.day,
    todayMonth: nowParts.month,
    todayYear: nowParts.year,
    daysInMonth,
    firstColIndex,
    summary: {
      totalCustomers,
      totalUnpaidCount,
      totalUnpaidAmount,
      totalPaidCount,
      totalPaidAmount,
      activeDaysCount
    },
    days
  };
}

function getCollectorBroadcastTargets(collector, opts = {}) {
  ensureCollectorPromisesTable();
  const nowParts = getJakartaNowParts();
  const month = Math.max(1, Math.min(12, Number(opts.month || nowParts.month) || nowParts.month));
  const year = Number(opts.year || nowParts.year) || nowParts.year;
  const todayDay = Math.max(1, Math.min(31, Number(opts.todayDay || nowParts.day) || nowParts.day));
  const scope = String(opts.scope || 'today').trim().toLowerCase();
  const areaFilter = String(opts.areaFilter || '').trim();

  const periodYm = `${year}-${String(month).padStart(2, '0')}`;
  const collectorId = Number(collector.id || 0);
  const { where, params } = buildCollectorWhereClause(collectorId, collector.area);
  const deferredSql = getDeferredOrNewInstallSql('c');

  let areaClause = '';
  const extraParams = [];
  if (areaFilter && areaFilter.toLowerCase() !== 'all') {
    areaClause = ' AND LOWER(TRIM(c.area)) = LOWER(TRIM(?))';
    extraParams.push(areaFilter);
  }

  let scopeClause = ` AND (i.status = 'unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted','inactive') AND NOT ${deferredSql}))`;
  extraParams.push(periodYm, periodYm);

  if (scope === 'today') {
    scopeClause += ' AND COALESCE(cp.promised_day, c.billing_day, c.isolate_day) = ?';
    extraParams.push(todayDay);
  } else if (scope === 'multi') {
    scopeClause += `
      AND c.id IN (
        SELECT customer_id FROM invoices
        WHERE status = 'unpaid'
        GROUP BY customer_id
        HAVING COUNT(1) > 1
      )
    `;
  }

  const rows = db.prepare(`
    SELECT c.id as customer_id,
           c.name as customer_name,
           c.phone as customer_phone,
           c.area as customer_area,
           c.status as customer_status,
           COALESCE(cp.promised_day, c.billing_day, c.isolate_day) as billing_day,
           p.name as package_name,
           COALESCE(i.amount, p.price, 0) as amount,
           i.id as invoice_id,
           i.status as invoice_status
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    ${getPromiseJoinSql('cp')}
    WHERE ${where}${areaClause}
      AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted','inactive')
      AND (i.status IS NULL OR i.status != 'paid')
      ${scopeClause}
    ORDER BY c.name ASC, c.id ASC
  `).all(month, year, month, year, ...params, ...extraParams);

  const seenPhones = new Set();
  const targets = [];
  for (const r of rows) {
    const rawPhone = String(r.customer_phone || '').trim();
    let digits = rawPhone.replace(/\D/g, '');
    if (!digits || digits.length < 9) continue;
    if (digits.startsWith('0')) digits = '62' + digits.slice(1);
    if (seenPhones.has(digits)) continue;
    seenPhones.add(digits);
    targets.push({
      customer_id: Number(r.customer_id),
      customer_name: r.customer_name || 'Pelanggan',
      customer_phone: rawPhone,
      wa_digits: digits,
      customer_area: r.customer_area || '',
      package_name: r.package_name || 'Internet',
      amount: Number(r.amount || 0),
      billing_day: Number(r.billing_day || 0) || null,
      invoice_id: r.invoice_id ? Number(r.invoice_id) : null
    });
  }
  return { month, year, todayDay, scope, targets };
}

module.exports = {
  DEFAULT_COLLECTOR_NOTIF_TEMPLATE,
  ensureCollectorPromisesTable,
  getDeferredOrNewInstallSql,
  getPromiseJoinSql,
  getJakartaNowParts,
  buildCollectorWhereClause,
  getCollectorDailyStats,
  getCollectorBillingCalendar,
  getCollectorBroadcastTargets,
  formatCollectorMessage,
  sendDailyCollectorNotifications
};
