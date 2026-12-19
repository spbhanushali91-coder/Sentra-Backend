const express = require('express');
const path = require('path');
const Incident = require('../models/Incident');
const User = require('../models/User');
const { CATEGORIES, STATUSES, STAFF_SETTABLE_STATUSES, ASSIGNABLE_ROLES } = require('../config/constants');
const { requireAuth, requireRole } = require('../middleware/auth');
const { upload, matchesSignature } = require('../middleware/upload');
const { uploadBuffer, destroyAsset, openAssetStream } = require('../services/evidenceStorage');
const { alertTaskAssigned, retractTaskAlerts , clearTaskAlerts  } = require('../services/realtime');

const router = express.Router();
router.use(requireAuth); // every incident route needs a signed-in user

const str = (v) => (typeof v === 'string' ? v : '');
const REF_RE = /^SEN-\d{4}-\d{6}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const bool = (v) => v === true || v === 'true' || v === 'on' || v === '1';
const bad = (res, message) => res.status(400).json({ success: false, message });
const notFound = (res) => res.status(404).json({ success: false, message: 'No report found with that reference ID.' });
const taskNotFound = (res) => res.status(404).json({ success: false, message: 'No task found with that reference ID.' });

// Which linked users get loaded (names only) for each kind of view.
const POP_OWNER = [{ path: 'assignedTo', select: 'name' }];
const POP_ADMIN = [{ path: 'reporter', select: 'name' }, { path: 'assignedTo', select: 'name' }];
const POP_TASK = [
  { path: 'reporter', select: 'name' },
  { path: 'assignedTo', select: 'name' },
  { path: 'assignedBy', select: 'name' },
];

// ------------------------------------------------------------------ submit
// POST /api/incidents   (student, staff)   JSON or multipart/form-data (+ optional "file")
router.post('/', requireRole('student', 'staff'), upload.single('file'), async (req, res, next) => {
  let asset = null; // set once the file is in Cloudinary, so we can remove it if anything later fails
  try {
    const b = req.body || {};
    const file = req.file;

    const date = str(b.date).trim();
    if (date && (!DATE_RE.test(date) || Number.isNaN(Date.parse(date)))) return bad(res, 'Select a valid incident date.');

    // Whitelist: status, reporter, referenceId can NEVER come from the client.
    const doc = new Incident({
      referenceId: 'SEN-0000-000000', // placeholder; the real number is allocated only after everything is valid
      title: str(b.title).trim(),
      category: str(b.category),
      description: str(b.description).trim(),
      location: str(b.location).trim(),
      incidentDate: date ? new Date(date + 'T00:00:00.000Z') : undefined,
      incidentTime: str(b.time).trim(),
      isOngoing: str(b.isOngoing).trim(),
      isSafe: str(b.isSafe).trim(),
      anonymous: bool(b.anon),
      reporter: req.user._id,
    });

    // 1) validate EVERYTHING before touching Cloudinary
    if (file && !matchesSignature(file.buffer, file.mimetype)) return bad(res, 'The file is not a valid image or PDF.');
    await doc.validate(); // throws ValidationError -> 400 via the error handler

    // 2) upload the evidence file (private asset)
    if (file) {
      asset = await uploadBuffer(file.buffer, file.mimetype); // throws StorageError -> 502
      doc.attachment = {
        originalName: path.basename(file.originalname).slice(0, 255),
        mimeType: file.mimetype,
        size: file.size, // size of the ORIGINAL upload
        publicId: asset.publicId,
        resourceType: asset.resourceType,
        deliveryType: asset.deliveryType,
        format: asset.format,
      };
    }

    // 3) reference number + save
    doc.referenceId = await Incident.nextReferenceId();
    await doc.save();

    res.status(201).json({ success: true, message: 'Report submitted', incident: doc.toOwnerView() });
  } catch (err) {
    if (asset) await destroyAsset(asset); // DB/counter failed after upload -> no orphan file left behind
    next(err);
  }
});

// ------------------------------------------------------------------ own reports
// GET /api/incidents/mine   (student, staff)   reports I FILED
router.get('/mine', requireRole('student', 'staff'), async (req, res, next) => {
  try {
    const items = await Incident.find({ reporter: req.user._id }).sort({ createdAt: -1 }).limit(200).populate(POP_OWNER);
    res.json({ success: true, incidents: items.map((i) => i.toOwnerView()) });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ track
// GET /api/incidents/track/:referenceId
// student/staff: ONLY their own report. Someone else's ID gets the same 404 as a non-existent ID
// (so IDs can't be probed). admin: any report, through the anonymity-safe admin view.
router.get('/track/:referenceId', async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);

    if (req.user.role === 'admin') {
      const inc = await Incident.findOne({ referenceId: ref }).populate(POP_ADMIN);
      return inc ? res.json({ success: true, incident: inc.toAdminView() }) : notFound(res);
    }
    const inc = await Incident.findOne({ referenceId: ref, reporter: req.user._id }).populate(POP_OWNER);
    if (!inc) return notFound(res);
    res.json({ success: true, incident: inc.toOwnerView() });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ staff tasks (reports ASSIGNED to me)
// These routes sit above "/:referenceId" so that "tasks" is never mistaken for a reference ID.

// GET /api/incidents/tasks/mine?status=   (staff)
router.get('/tasks/mine', requireRole('staff'), async (req, res, next) => {
  try {
    const filter = { assignedTo: req.user._id };
    const s = req.query.status;
    if (s !== undefined && s !== '') {
      if (typeof s !== 'string' || !STATUSES.includes(s)) return bad(res, 'Invalid status.');
      filter.status = s;
    }
    const [items, grouped] = await Promise.all([
      Incident.find(filter).sort({ assignedAt: -1 }).limit(200).populate(POP_TASK),
      Incident.aggregate([{ $match: { assignedTo: req.user._id } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const stats = { total: 0, ...Object.fromEntries(STATUSES.map((x) => [x, 0])) };
    for (const g of grouped) { stats[g._id] = g.n; stats.total += g.n; }
    res.json({ success: true, tasks: items.map((i) => i.toTaskView()), stats });
  } catch (err) { next(err); }
});

// GET /api/incidents/tasks/:referenceId   (staff)   one task, only if it is assigned to me
router.get('/tasks/:referenceId', requireRole('staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return taskNotFound(res);
    const inc = await Incident.findOne({ referenceId: ref, assignedTo: req.user._id }).populate(POP_TASK);
    if (!inc) return taskNotFound(res);
    res.json({ success: true, task: inc.toTaskView() });
  } catch (err) { next(err); }
});

// PATCH /api/incidents/tasks/:referenceId   (staff)   only status ("In Review" / "Resolved") and outcome
router.patch('/tasks/:referenceId', requireRole('staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return taskNotFound(res);
    const b = req.body || {};
    const changes = {};

    if (b.status !== undefined) {
      if (typeof b.status !== 'string' || !STAFF_SETTABLE_STATUSES.includes(b.status))
        return bad(res, 'Choose "In Review" or "Resolved".');
      changes.status = b.status;
    }
    if (b.outcome !== undefined) {
      if (typeof b.outcome !== 'string') return bad(res, 'Invalid outcome.');
      const outcome = b.outcome.trim();
      if (outcome.length > 2000) return bad(res, 'Outcome must be 2000 characters or fewer.');
      changes.outcome = outcome;
    }
    if (!Object.keys(changes).length) return bad(res, 'Nothing to update.');

    const inc = await Incident.findOne({ referenceId: ref, assignedTo: req.user._id }).populate(POP_TASK);
    if (!inc) return taskNotFound(res);
    if (inc.status === 'Resolved') return bad(res, 'This task is already resolved. Ask the admin to reopen it.');

    const finalStatus = changes.status || inc.status;
    const finalOutcome = changes.outcome !== undefined ? changes.outcome : inc.outcome;
    if (finalStatus === 'Resolved' && !finalOutcome) return bad(res, 'Write the outcome before marking this as resolved.');

    inc.set(changes);
    await inc.save();

    // Working on the task counts as accepting it. Closing the pending buzzer here stops a wrong escalation to the admins.
    // The update is already saved, so a failure here must not fail the request.
    try { await clearTaskAlerts(req.user._id, inc.referenceId, req.user.name); }
    catch (e) { console.error('Could not clear task alert:', e.message); }

    res.json({ success: true, message: 'Task updated', task: inc.toTaskView() });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ admin list
// GET /api/incidents?status=&category=&page=&limit=   (admin)
router.get('/', requireRole('admin'), async (req, res, next) => {
  try {
    const q = req.query;
    const filter = {};
    for (const [key, allowed] of [['status', STATUSES], ['category', CATEGORIES]]) {
      if (q[key] === undefined || q[key] === '') continue;
      if (typeof q[key] !== 'string' || !allowed.includes(q[key])) return bad(res, `Invalid ${key}.`);
      filter[key] = q[key];
    }
    const page = Math.max(1, parseInt(str(q.page), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(str(q.limit), 10) || 25));

    const [items, total, grouped] = await Promise.all([
      Incident.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate(POP_ADMIN),
      Incident.countDocuments(filter),
      Incident.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]), // dashboard counters, ignore filters
    ]);
    const stats = { total: 0, ...Object.fromEntries(STATUSES.map((s) => [s, 0])) };
    for (const g of grouped) { stats[g._id] = g.n; stats.total += g.n; }

    res.json({ success: true, incidents: items.map((i) => i.toAdminView()), total, page, limit, stats });
  } catch (err) { next(err); }
});

// GET /api/incidents/:referenceId   (admin)
router.get('/:referenceId', requireRole('admin'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);
    const inc = await Incident.findOne({ referenceId: ref }).populate(POP_ADMIN);
    inc ? res.json({ success: true, incident: inc.toAdminView() }) : notFound(res);
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ admin assigns a report to a staff member
// POST /api/incidents/:referenceId/assign   (admin)   body: { staffId }
router.post('/:referenceId/assign', requireRole('admin'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);

    const staffId = str((req.body || {}).staffId).trim();
    if (!OBJECT_ID_RE.test(staffId)) return bad(res, 'Choose a staff member.');

    const staff = await User.findOne({ _id: staffId, role: { $in: ASSIGNABLE_ROLES }, isActive: true });
    if (!staff) return bad(res, 'That staff member is not available.');

    const inc = await Incident.findOne({ referenceId: ref }).populate(POP_ADMIN);
    if (!inc) return notFound(res);
    if (inc.status === 'Resolved') return bad(res, 'This report is already resolved.');
    if (String(inc.reporter._id || inc.reporter) === String(staff._id))
      return bad(res, 'A staff member cannot be assigned their own report.');
    if (inc.assignedTo && String(inc.assignedTo._id || inc.assignedTo) === String(staff._id))
      return bad(res, `Already assigned to ${staff.name}.`);

       const previousId = inc.assignedTo ? String(inc.assignedTo._id || inc.assignedTo) : null;

    inc.assignedTo = staff; // assigning the document (not just the id) keeps the name populated for the response
    inc.assignedBy = req.user;
    inc.assignedAt = new Date();
    inc.assignee = ''; // the old free-text name is replaced by the real assignment
    await inc.save();

    // Buzz the new staff member: the alert is saved first, then pushed over the websocket.
    // The assignment is already saved, so if the alert fails the admin is told instead of the request failing.
    let alert = { sent: false, delivered: 0 };
    try {
      const r = await alertTaskAssigned({ staff, incident: inc, admin: req.user });
      alert = { sent: true, delivered: r.delivered }; // delivered = tabs/devices open now; 0 = they see it on next sign-in
    } catch (e) {
      console.error('Could not send task alert:', e.message);
    }
    // If it was reassigned, the previous person's un-accepted buzzer for this report is removed.
    if (previousId) {
      try { await retractTaskAlerts(previousId, inc.referenceId); }
      catch (e) { console.error('Could not retract old alert:', e.message); }
    }

    res.json({ success: true, message: `Assigned to ${staff.name}`, incident: inc.toAdminView(), alert });
      } catch (err) { next(err); }
});

// ------------------------------------------------------------------ admin update
// PATCH /api/incidents/:referenceId   (admin)   only status / category / assignee / outcome
router.patch('/:referenceId', requireRole('admin'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);
    const b = req.body || {};
    const changes = {};

    if (b.status !== undefined) {
      if (typeof b.status !== 'string' || !STATUSES.includes(b.status)) return bad(res, 'Invalid status.');
      changes.status = b.status;
    }
    if (b.category !== undefined) {
      if (typeof b.category !== 'string' || !CATEGORIES.includes(b.category)) return bad(res, 'Invalid category.');
      changes.category = b.category;
    }
    for (const k of ['assignee', 'outcome']) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'string') return bad(res, `Invalid ${k}.`);
      changes[k] = b[k].trim();
    }
    if (!Object.keys(changes).length) return bad(res, 'Nothing to update.');

    const inc = await Incident.findOne({ referenceId: ref }).populate(POP_ADMIN);
    if (!inc) return notFound(res);
    inc.set(changes);
    await inc.save();
    res.json({ success: true, message: 'Changes saved', incident: inc.toAdminView() });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ evidence file
// GET /api/incidents/:referenceId/attachment   (the reporter, the staff member it is assigned to, or an admin)
// Ownership is checked FIRST; only then does the backend fetch the private file from Cloudinary
// and stream it. The client never receives a Cloudinary URL.
router.get('/:referenceId/attachment', async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);
    const filter =
      req.user.role === 'admin'
        ? { referenceId: ref }
        : { referenceId: ref, $or: [{ reporter: req.user._id }, { assignedTo: req.user._id }] };
    const inc = await Incident.findOne(filter);
    if (!inc || !inc.attachment?.publicId) return notFound(res);

    const a = inc.attachment;
    const { stream, contentLength } = await openAssetStream({ publicId: a.publicId, resourceType: a.resourceType, deliveryType: a.deliveryType });

    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.attachment(a.originalName || 'attachment'); // Content-Disposition: attachment
    res.type(a.mimeType);
    if (contentLength) res.set('Content-Length', contentLength);
    stream.on('error', (e) => { console.error('Attachment stream error:', e.message); res.destroy(e); });
    stream.pipe(res);
  } catch (err) { next(err); }
});

module.exports = router;