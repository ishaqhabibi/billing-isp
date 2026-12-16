const db = require('../config/database');
const { getSetting } = require('../config/settingsManager');
const { logger } = require('../config/logger');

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

function getCollectorDailyStats(collector, nowParts = getJakartaNowParts()) {
  const { year, month, day } = nowParts;
  const periodYm = `${year}-${String(month).padStart(2, '0')}`;
  const periodYmNum = year * 100 + month;
  const { where, params } = buildCollectorWhereClause(Number(collector.id), collector.area);

  const periodRow = db.prepare(`
    SELECT
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT (c.install_date IS NOT NULL AND length(trim(c.install_date)) >= 7 AND strftime('%Y-%m', c.install_date) >= ?))) AND COALESCE(c.billing_day, c.isolate_day)=? THEN 1 ELSE 0 END) as today_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT (c.install_date IS NOT NULL AND length(trim(c.install_date)) >= 7 AND strftime('%Y-%m', c.install_date) >= ?))) AND COALESCE(c.billing_day, c.isolate_day)=? THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as today_total,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT (c.install_date IS NOT NULL AND length(trim(c.install_date)) >= 7 AND strftime('%Y-%m', c.install_date) >= ?))) THEN 1 ELSE 0 END) as unpaid_count,
      SUM(CASE WHEN (i.status='unpaid' OR (i.status IS NULL AND COALESCE(c.status,'active') NOT IN ('frozen','disconnected','deleted') AND NOT (c.install_date IS NOT NULL AND length(trim(c.install_date)) >= 7 AND strftime('%Y-%m', c.install_date) >= ?))) THEN COALESCE(i.amount, p.price, 0) ELSE 0 END) as unpaid_total
    FROM customers c
    LEFT JOIN packages p ON c.package_id = p.id
    LEFT JOIN invoices i ON i.customer_id = c.id AND i.period_month = ? AND i.period_year = ?
    WHERE ${where}
  `).get(periodYm, day, periodYm, day, periodYm, periodYm, month, year, ...params) || {};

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

module.exports = {
  DEFAULT_COLLECTOR_NOTIF_TEMPLATE,
  getJakartaNowParts,
  getCollectorDailyStats,
  formatCollectorMessage,
  sendDailyCollectorNotifications
};
