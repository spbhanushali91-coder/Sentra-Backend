const express = require('express');
const mongoose = require('mongoose');
const Incident = require('../models/Incident');
const User = require('../models/User');
const { buildCsv, buildPdf } = require('../services/reportExport');
const { STATUSES, CATEGORIES, SLA_HOURS } = require('../config/constants');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireRole('admin')); // every route in this file is admin only

const IST_MS = 5.5 * 3600 * 1000;

// ------------------------------------------------------------------ meta
// GET /api/admin/meta   (admin)   lists the admin screens need (the staff list for "assign" comes from GET /api/users)
router.get('/meta', (req, res) =>
  res.json({ success: true, slaHours: SLA_HOURS, statuses: STATUSES, categories: CATEGORIES }));

// ------------------------------------------------------------------ stats + monthly trend
// GET /api/admin/stats   (admin)   numbers for the Overview screen. Everything is counted in the database.
router.get('/stats', async (req, res, next) => {
  try {
    const nowIst = new Date(Date.now() + IST_MS);
    const y = nowIst.getUTCFullYear();
    const m = nowIst.getUTCMonth();
    const start = new Date(Date.UTC(y, m - 11, 1) - IST_MS); // first day of the month, 11 months back (IST)
    const breachBefore = new Date(Date.now() - SLA_HOURS * 3600 * 1000);

    const [byStatus, byCategory, monthly, breached, resolution] = await Promise.all([
      Incident.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
      Incident.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }]),
      Incident.aggregate([
        { $match: { createdAt: { $gte: start } } },
        { $group: {
          _id: { $dateToString: { format: '%Y-%m', date: '$createdAt', timezone: 'Asia/Kolkata' } },
          total: { $sum: 1 },
          resolved: { $sum: { $cond: [{ $eq: ['$status', 'Resolved'] }, 1, 0] } },
        } },
      ]),
      Incident.countDocuments({ status: 'Pending', createdAt: { $lt: breachBefore } }),
      Incident.aggregate([
        { $match: { status: 'Resolved', resolvedAt: { $exists: true, $ne: null } } },
        { $group: { _id: null, avgMs: { $avg: { $subtract: ['$resolvedAt', '$createdAt'] } }, n: { $sum: 1 } } },
      ]),
    ]);

    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    let total = 0;
    for (const g of byStatus) { counts[g._id] = g.n; total += g.n; }

    const found = Object.fromEntries(monthly.map((r) => [r._id, r]));
    const trend = [];
    for (let i = 11; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - i, 1));
      const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
      trend.push({
        month: key,
        label: d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit', timeZone: 'UTC' }),
        total: found[key]?.total || 0,
        resolved: found[key]?.resolved || 0,
      });
    }

    res.json({
      success: true,
      total, ...counts, byStatus: counts,
      byCategory: Object.fromEntries(CATEGORIES.map((c) => [c, byCategory.find((x) => x._id === c)?.n || 0])),
      trend,
      slaBreached: breached,
      slaHours: SLA_HOURS,
      avgResolutionHours: resolution[0] ? Math.round(resolution[0].avgMs / 3600000) : null,
    });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ users
// GET /api/admin/users   (admin)   everyone, newest first. The page does search and role filtering.
router.get('/users', async (req, res, next) => {
  try {
    const users = await User.find().sort({ createdAt: -1 }).limit(1000);
    res.json({ success: true, users });
  } catch (err) { next(err); }
});

// PATCH /api/admin/users/:id   (admin)   { action: 'approve' | 'disable' | 'enable' }
const USER_ACTIONS = {
  approve: { isApproved: true },
  disable: { isActive: false },
  enable: { isActive: true },
};

router.patch('/users/:id', async (req, res, next) => {
  try {
    const action = String(req.body?.action || '');
    if (!Object.hasOwn(USER_ACTIONS, action)) {
      return res.status(400).json({ success: false, message: 'Invalid action.' });
    }

    // Admin accounts cannot be changed here, so an admin can never lock out admins (or themselves).
    const user = mongoose.isValidObjectId(req.params.id)
      ? await User.findOneAndUpdate(
        { _id: req.params.id, role: { $ne: 'admin' } },
        { $set: USER_ACTIONS[action] },
        { new: true }
      )
      : null;
    if (!user) return res.status(404).json({ success: false, message: 'User not found.' });

    res.json({ success: true, message: 'User updated.', user });
  } catch (err) { next(err); }
});

// POST /api/admin/reports/export  { format: 'csv' | 'pdf', ids: [referenceId] }  -> the reports shown on screen, as a file.
router.post('/reports/export', async (req, res, next) => {
  try {
    const { format, ids } = req.body || {};
    if (format !== 'csv' && format !== 'pdf') return res.status(400).json({ success: false, message: 'Choose CSV or PDF.' });
    if (!Array.isArray(ids) || !ids.length || ids.length > 2000 || !ids.every((x) => typeof x === 'string'))
      return res.status(400).json({ success: false, message: 'Choose between 1 and 2000 reports to export.' });

    const found = await Incident.find({ referenceId: { $in: ids } })
      .populate([{ path: 'reporter', select: 'name' }, { path: 'assignedTo', select: 'name' }]);
    const byId = new Map(found.map((i) => [i.referenceId, i.toAdminView()]));
    const reports = ids.map((id) => byId.get(id)).filter(Boolean); // same order as on screen

    const body = format === 'csv' ? buildCsv(reports) : await buildPdf(reports);
    res.set({
      'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/pdf',
      'Content-Disposition': `attachment; filename="sentra-reports.${format}"`,
      'Cache-Control': 'no-store',
    });
    res.send(body);
  } catch (err) { next(err); }
});

module.exports = router;