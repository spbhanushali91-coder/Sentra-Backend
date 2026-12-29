const express = require('express');
const User = require('../models/User');
const Incident = require('../models/Incident');
const { ASSIGNABLE_ROLES } = require('../config/constants');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireRole('admin')); // only the admin may list people

// GET /api/users?role=staff   (admin)
// Used by the "assign to" dropdown. Only roles in ASSIGNABLE_ROLES can be listed (so a student list can never leak).
// openTasks = how many unresolved reports each staff member already holds, so the admin can pick someone free.
router.get('/', async (req, res, next) => {
  try {
    const role = req.query.role === undefined || req.query.role === '' ? 'staff' : req.query.role;
    if (typeof role !== 'string' || !ASSIGNABLE_ROLES.includes(role))
      return res.status(400).json({ success: false, message: 'Invalid role.' });

    const users = await User.find({ role, isActive: true, isApproved: { $ne: false } }).sort({ name: 1 }).limit(500);

    const counts = await Incident.aggregate([
      { $match: { assignedTo: { $in: users.map((u) => u._id) }, status: { $ne: 'Resolved' } } },
      { $group: { _id: '$assignedTo', n: { $sum: 1 } } },
    ]);
    const open = new Map(counts.map((c) => [String(c._id), c.n]));

    res.json({
      success: true,
      users: users.map((u) => ({ id: String(u._id), name: u.name, email: u.email, openTasks: open.get(String(u._id)) || 0 })),
    });
  } catch (err) { next(err); }
});

module.exports = router;