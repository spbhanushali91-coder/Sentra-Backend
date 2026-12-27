const express = require('express');
const Announcement = require('../models/Announcement');
const Incident = require('../models/Incident');
const { requireAuth, requireRole } = require('../middleware/auth');

// GET    /api/campus/announcements      everyone signed in (latest 20)
// POST   /api/campus/announcements      admin   { title, message }
// DELETE /api/campus/announcements/:id  admin
// GET    /api/campus/insights           everyone signed in   this month's report counts by category

const router = express.Router();
router.use(requireAuth);

const MIN_COUNT = 5; // smaller counts are hidden, so nobody can be picked out
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const bad = (res, message) => res.status(400).json({ success: false, message });
const view = (a) => ({ id: String(a._id), title: a.title, message: a.message, createdAt: a.createdAt });

router.get('/announcements', async (req, res, next) => {
  try {
    const rows = await Announcement.find().sort({ createdAt: -1 }).limit(20);
    res.json({ success: true, announcements: rows.map(view) });
  } catch (err) { next(err); }
});

router.post('/announcements', requireRole('admin'), async (req, res, next) => {
  try {
    const title = str(req.body?.title);
    const message = str(req.body?.message);
    if (!title || title.length > 150) return bad(res, 'Enter a title of up to 150 characters.');
    if (!message || message.length > 1000) return bad(res, 'Enter a message of up to 1000 characters.');
    const row = await Announcement.create({ title, message, postedBy: req.user._id });
    res.status(201).json({ success: true, announcement: view(row) });
  } catch (err) { next(err); }
});

router.delete('/announcements/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const gone = /^[a-f\d]{24}$/i.test(req.params.id) && await Announcement.findByIdAndDelete(req.params.id);
    if (!gone) return res.status(404).json({ success: false, message: 'Announcement not found.' });
    res.json({ success: true, message: 'Announcement removed.' });
  } catch (err) { next(err); }
});

router.get('/insights', async (req, res, next) => {
  try {
    // Start of the current month in India time (UTC+5:30).
    const offset = 5.5 * 3600 * 1000;
    const now = new Date(Date.now() + offset);
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - offset);

    const rows = await Incident.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: '$category', count: { $sum: 1 } } },
      { $match: { count: { $gte: MIN_COUNT } } },
      { $sort: { count: -1 } },
    ]);
    res.json({ success: true, since, categories: rows.map((r) => ({ category: r._id, count: r.count })) });
  } catch (err) { next(err); }
});

module.exports = router;
