const express = require('express');
const Notification = require('../models/Notification');
const { acknowledge } = require('../services/realtime');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth); // everyone sees only THEIR OWN alerts (the filter always uses req.user._id)

// GET /api/notifications/mine?status=pending
// REST fallback for the websocket: the same alerts, for when the socket is down or the page was just opened.
// status=pending -> only alerts not accepted yet. No status -> the latest 50 (accepted ones too).
router.get('/mine', async (req, res, next) => {
  try {
    const s = req.query.status;
    if (s !== undefined && s !== '' && s !== 'pending')
      return res.status(400).json({ success: false, message: 'Invalid status.' });

    const filter = { recipient: req.user._id };
    if (s === 'pending') filter.ackAt = null;

    const [items, pending] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).limit(50),
      Notification.countDocuments({ recipient: req.user._id, ackAt: null }),
    ]);
    res.json({ success: true, alerts: items.map((n) => n.toClient()), pending });
  } catch (err) { next(err); }
});

// POST /api/notifications/:id/ack
// Same as the socket event "alert:ack": the staff member presses "Accept". Safe to call twice.
router.post('/:id/ack', async (req, res, next) => {
  try {
    const r = await acknowledge({ id: String(req.user._id), name: req.user.name }, req.params.id);
    if (!r.ok) return res.status(404).json({ success: false, message: r.message || 'Alert not found.' });
    res.json({ success: true, message: r.already ? 'Already accepted.' : 'Accepted.', ref: r.ref });
  } catch (err) { next(err); }
});

module.exports = router;