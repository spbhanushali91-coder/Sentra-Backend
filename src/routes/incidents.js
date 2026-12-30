const express = require('express');
const path = require('path');
const Incident = require('../models/Incident');
const AuditLog = require('../models/AuditLog');
const { emitToUser, emitToAdmins } = require('../services/realtime');
const User = require('../models/User');
const { CATEGORIES, STATUSES, STAFF_SETTABLE_STATUSES, ASSIGNABLE_ROLES } = require('../config/constants');
const { requireAuth, requireRole } = require('../middleware/auth');
const { upload, matchesSignature } = require('../middleware/upload');
const { uploadBuffer, destroyAsset, openAssetStream } = require('../services/evidenceStorage');
const { alertTaskAssigned, retractTaskAlerts , clearTaskAlerts, notifyReporter, notifyMessage, notifyChat, notifyReopenRequest } = require('../services/realtime');
const { sendMail, templates } = require('../services/email');
const { buildReceiptPdf } = require('../services/receiptPdf');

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

// Student alerts: tell the reporter that their report was received / that its status changed.
// Never throws: the change is already saved, so a failed alert is only logged. notifyReporter itself
// skips reporters who are not students.
const NOTIFY_STATUSES = ['In Review', 'Resolved']; // moving back to "Pending" does not alert the student
async function emailResolved(incident) {
  try {
    const reporterId = incident.reporter?._id || incident.reporter;
    const user = await User.findById(reporterId).select('email');
    if (user?.email) await sendMail({ to: user.email, ...templates.resolved(incident) });
  } catch (e) { console.error('Could not send resolved email:', e.message); }
}

async function tellReporter(incident, type) {
  try { await notifyReporter({ incident, type }); }
  catch (e) { console.error('Could not send student alert:', e.message); }
  if (type === 'report_status' && incident.status === 'Resolved') {
    emailResolved(incident); // not awaited: the response must not wait for the mail server
  }
}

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
    await tellReporter(doc, 'report_received'); // its own try/catch: a failed alert must never undo the saved report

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

// ------------------------------------------------------------------ chat
// GET  /api/incidents/chats                              my chat list with unread counts (all roles)
// GET  /api/incidents/:referenceId/messages?thread=      reporter (default) | internal. Opening marks it read.
// POST /api/incidents/:referenceId/messages              { text, thread }
// reporter thread: reporter, admin, assigned staff. internal thread: admin and assigned staff ONLY.
const MAX_MESSAGES = 100;
const THREADS = {
  reporter: { list: 'messages', read: 'chatRead' },
  internal: { list: 'internalMessages', read: 'internalRead' },
};

// Which side I am on for this report, or null if it is not my report.
function sideOf(req, inc) {
  const me = String(req.user._id);
  if (String(inc.reporter) === me) return 'reporter';
  if (req.user.role === 'admin') return 'admin';
  if (inc.assignedTo && String(inc.assignedTo._id || inc.assignedTo) === me) return 'staff';
  return null;
}

// The reporter only ever sees "team": never a name, never whether it was the admin or the staff.
const messageView = (m, side) => ({
  from: side === 'reporter' && m.from !== 'reporter' ? 'team' : m.from,
  mine: m.from === side,
  text: m.text,
  at: m.at,
});

// What the chat header / list row shows. The reporter's name is never included.
const chatInfo = (inc, side) => ({
  id: inc.referenceId, side, title: inc.title, category: inc.category, location: inc.location,
  status: inc.status, anon: inc.anonymous, closed: inc.status === 'Resolved',
  staff: side === 'reporter' ? null : inc.assignedTo?.name || null,
  hasInternal: side !== 'reporter' && Boolean(inc.assignedTo),
});

async function threadFor(req, name) {
  const ref = str(req.params.referenceId).trim().toUpperCase();
  if (!REF_RE.test(ref) || !Object.hasOwn(THREADS, name)) return null;
  const inc = await Incident.findOne({ referenceId: ref }).populate('assignedTo', 'name');
  if (!inc) return null;
  const side = sideOf(req, inc);
  if (!side || (name === 'internal' && side === 'reporter')) return null;
  return { inc, side, ...THREADS[name] };
}

// Must stay ABOVE router.get('/:referenceId'), otherwise "chats" is read as a reference ID.
router.get('/chats', async (req, res, next) => {
  try {
    const me = req.user._id;
    const filter = req.user.role === 'admin'
      ? { $or: [{ assignedTo: { $ne: null } }, { 'messages.0': { $exists: true } }, { reporter: me }] }
      : { $or: [{ reporter: me }, { assignedTo: me }] };
    const incidents = await Incident.find(filter).sort({ updatedAt: -1 }).limit(500).populate('assignedTo', 'name');

    const chats = incidents.map((inc) => {
      const side = sideOf(req, inc);
      const all = [
        ...inc.messages.map((m) => ({ ...messageView(m, side), thread: 'reporter' })),
        ...(side === 'reporter' ? [] : inc.internalMessages.map((m) => ({ ...messageView(m, side), thread: 'internal' }))),
      ].sort((a, b) => b.at - a.at);
      return {
        ...chatInfo(inc, side),
        unread: { reporter: inc.unreadCount('reporter', side), internal: inc.unreadCount('internal', side) },
        last: all[0] || null,
      };
    }).sort((a, b) => (b.last?.at || 0) - (a.last?.at || 0));

    res.json({ success: true, chats });
  } catch (err) { next(err); }
});

router.get('/:referenceId/messages', async (req, res, next) => {
  try {
    const name = str(req.query.thread) || 'reporter';
    const t = await threadFor(req, name);
    if (!t) return notFound(res);
    // timestamps: false -> just reading must not change "Updated ... ago"
    await Incident.updateOne({ _id: t.inc._id }, { $set: { [`${t.read}.${t.side}`]: new Date() } }, { timestamps: false });
    res.json({ success: true, chat: chatInfo(t.inc, t.side), messages: t.inc[t.list].map((m) => messageView(m, t.side)) });
  } catch (err) { next(err); }
});

router.post('/:referenceId/messages', async (req, res, next) => {
  try {
    const name = str(req.body?.thread) || 'reporter';
    const t = await threadFor(req, name);
    if (!t) return notFound(res);
    const { inc, side, list, read } = t;
    const internal = name === 'internal';

    const text = str(req.body?.text).trim();
    if (!text || text.length > 1000) return bad(res, 'Write a message of up to 1000 characters.');
    if (inc.status === 'Resolved') return bad(res, 'This report is resolved, so messages are closed.');
    if (internal && !inc.assignedTo) return bad(res, 'Assign a staff member to use the internal chat.');

    // One atomic write: two people sending together cannot overwrite each other.
    const now = new Date();
    const updated = await Incident.findOneAndUpdate(
      { _id: inc._id, status: { $ne: 'Resolved' }, [`${list}.${MAX_MESSAGES - 1}`]: { $exists: false } },
      { $push: { [list]: { from: side, text, at: now } }, $set: { [`${read}.${side}`]: now } },
      { new: true, timestamps: !internal } // internal notes must not show the reporter an "update"
    );
    if (!updated) return bad(res, 'No more messages can be added to this report.');
    // The message is already saved, so a failed alert is only logged.
    try {
      if (notifyChat) await notifyChat({ incident: updated, from: side, thread: name });
      else if (!internal) await notifyMessage({ incident: updated, from: side });
    } catch (e) { console.error('Could not send message alert:', e.message); }

    res.status(201).json({ success: true, messages: updated[list].map((m) => messageView(m, side)) });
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
    const prevStatus = inc.status;
    const finalStatus = changes.status || inc.status;
    const finalOutcome = changes.outcome !== undefined ? changes.outcome : inc.outcome;
    if (finalStatus === 'Resolved' && !finalOutcome) return bad(res, 'Write the outcome before marking this as resolved.');

    inc.set(changes);
    await inc.save();
    if (inc.status !== prevStatus) await audit(inc, req.user, 'status', { from: prevStatus, to: inc.status });

    // Working on the task counts as accepting it. Closing the pending buzzer here stops a wrong escalation to the admins.
    // The update is already saved, so a failure here must not fail the request.
    try { await clearTaskAlerts(req.user._id, inc.referenceId, req.user.name); }
    catch (e) { console.error('Could not clear task alert:', e.message); }
    if (inc.status !== prevStatus && NOTIFY_STATUSES.includes(inc.status)) await tellReporter(inc, 'report_status');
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

    const staff = await User.findOne({ _id: staffId, role: { $in: ASSIGNABLE_ROLES }, isActive: true, isApproved: { $ne: false } });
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
    await audit(inc, req.user, 'assign', { to: staff.name });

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
    const prevStatus = inc.status;
    const prevCategory = inc.category;
    inc.set(changes);
    await inc.save();
    if (inc.status !== prevStatus) await audit(inc, req.user, 'status', { from: prevStatus, to: inc.status });
    if (inc.category !== prevCategory) await audit(inc, req.user, 'category', { from: prevCategory, to: inc.category });
    if (inc.status !== prevStatus && NOTIFY_STATUSES.includes(inc.status)) await tellReporter(inc, 'report_status');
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
    if (!inc) return notFound(res);

    // ?n=1, 2, 3 picks a file that was added later; without it, the original one.
    const n = Number(req.query.n) || 0;
    const a = n ? inc.extraAttachments?.[n - 1] : inc.attachment;
    if (!a) return notFound(res);
    const { stream, contentLength } = await openAssetStream({ publicId: a.publicId, resourceType: a.resourceType, deliveryType: a.deliveryType });

    res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
    res.attachment(a.originalName || 'attachment'); // Content-Disposition: attachment
    res.type(a.mimeType);
    if (contentLength) res.set('Content-Length', contentLength);
    stream.on('error', (e) => { console.error('Attachment stream error:', e.message); res.destroy(e); });
    stream.pipe(res);
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ add evidence / withdraw (reporter, Pending only)
const MAX_EXTRA_FILES = 3;

router.post('/:referenceId/evidence', requireRole('student', 'staff'), upload.single('file'), async (req, res, next) => {
  let asset = null;
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    const inc = REF_RE.test(ref) ? await Incident.findOne({ referenceId: ref, reporter: req.user._id }) : null;
    if (!inc) return notFound(res);
    if (inc.status !== 'Pending') return bad(res, 'Files can be added only while the report is pending.');
    if (inc.extraAttachments.length >= MAX_EXTRA_FILES) return bad(res, `You can add up to ${MAX_EXTRA_FILES} more files.`);

    const file = req.file;
    if (!file) return bad(res, 'Choose a file to add.');
    if (!matchesSignature(file.buffer, file.mimetype)) return bad(res, 'The file is not a valid image or PDF.');

    asset = await uploadBuffer(file.buffer, file.mimetype);
    const updated = await Incident.findOneAndUpdate(
      { _id: inc._id, status: 'Pending', [`extraAttachments.${MAX_EXTRA_FILES - 1}`]: { $exists: false } },
      { $push: { extraAttachments: {
        originalName: path.basename(file.originalname).slice(0, 255), mimeType: file.mimetype, size: file.size,
        publicId: asset.publicId, resourceType: asset.resourceType, deliveryType: asset.deliveryType, format: asset.format,
      } } },
      { new: true }
    );
    if (!updated) {
      await destroyAsset(asset);
      return bad(res, 'The file could not be added. Refresh and try again.');
    }
    asset = null; // saved, so it must not be removed now
    res.status(201).json({ success: true, message: 'File added.', incident: updated.toOwnerView() });
  } catch (err) {
    if (asset) await destroyAsset(asset);
    next(err);
  }
});

router.post('/:referenceId/withdraw', requireRole('student', 'staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    if (!REF_RE.test(ref)) return notFound(res);
    const inc = await Incident.findOneAndUpdate(
      { referenceId: ref, reporter: req.user._id, status: 'Pending' },
      { $set: { withdrawnAt: new Date() } },
      { new: true }
    );
    if (!inc) {
      if (!(await Incident.exists({ referenceId: ref, reporter: req.user._id, withdrawnAt: null }))) return notFound(res);
      return bad(res, 'Only a pending report can be withdrawn.');
    }
    if (inc.assignedTo) {
      try { await retractTaskAlerts(inc.assignedTo, inc.referenceId); }
      catch (e) { console.error('Could not remove task alerts:', e.message); }
    }
    res.json({ success: true, message: 'Report withdrawn.' });
  } catch (err) { next(err); }
});

// POST /api/incidents/:referenceId/escalate   reporter   unresolved report older than 7 days -> email admins
const ESCALATE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
router.post('/:referenceId/escalate', requireRole('student', 'staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    const inc = REF_RE.test(ref) ? await Incident.findOne({ referenceId: ref, reporter: req.user._id }) : null;
    if (!inc) return notFound(res);
    if (inc.status === 'Resolved') return bad(res, 'This report is already resolved.');

    const cutoff = new Date(Date.now() - ESCALATE_AFTER_MS);
    if (inc.createdAt > cutoff) return bad(res, 'You can send this to admin after 7 days.');

    const admins = await User.find({ role: 'admin', isActive: true }).select('email');
    const to = admins.map((a) => a.email).filter(Boolean);
    if (!to.length) return bad(res, 'No admin is available to receive this.');

    // Claim first, so double clicks cannot send two emails.
    const claim = await Incident.updateOne(
      { _id: inc._id, $or: [{ lastEscalatedAt: null }, { lastEscalatedAt: { $lte: cutoff } }] },
      { $set: { lastEscalatedAt: new Date() } },
      { timestamps: false }
    );
    if (!claim.modifiedCount) return bad(res, 'You already sent this to admin in the last 7 days.');

    if (!(await sendMail({ to, ...templates.escalation(inc) }))) {
      await Incident.updateOne({ _id: inc._id }, { $set: { lastEscalatedAt: inc.lastEscalatedAt || null } }, { timestamps: false });
      return bad(res, 'Could not send the email. Please try again.');
    }
    res.json({ success: true, message: 'Sent to admin.' });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ resolution feedback and reopen
// POST /api/incidents/:referenceId/feedback   reporter   { satisfied: true | false, comment? }  (comment needed if false)
// POST /api/incidents/:referenceId/reopen     admin      only after the reporter said "not resolved"
router.post('/:referenceId/feedback', requireRole('student', 'staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    const inc = REF_RE.test(ref) ? await Incident.findOne({ referenceId: ref, reporter: req.user._id }) : null;
    if (!inc) return notFound(res);

    const satisfied = req.body?.satisfied;
    const comment = str(req.body?.comment).trim();
    if (typeof satisfied !== 'boolean') return bad(res, 'Say whether you are satisfied.');
    if (!satisfied && !comment) return bad(res, 'Tell us what is still not resolved.');
    if (comment.length > 1000) return bad(res, 'The comment is too long.');
    if (inc.status !== 'Resolved') return bad(res, 'Feedback can be given after the report is resolved.');

    const updated = await Incident.findOneAndUpdate(
      { _id: inc._id, status: 'Resolved', feedbacks: { $not: { $elemMatch: { resolvedAt: inc.resolvedAt } } } },
      { $push: { feedbacks: { satisfied, comment, resolvedAt: inc.resolvedAt, at: new Date() } } },
      { new: true }
    );
    if (!updated) return bad(res, 'You have already given feedback.');

    if (!satisfied) {
      try { await notifyReopenRequest(updated); }
      catch (e) { console.error('Could not send reopen alert:', e.message); }
    }
    res.status(201).json({ success: true, message: 'Thank you for your feedback.', incident: updated.toOwnerView() });
  } catch (err) { next(err); }
});

router.post('/:referenceId/reopen', requireRole('admin'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    const inc = REF_RE.test(ref) ? await Incident.findOne({ referenceId: ref }) : null;
    if (!inc) return notFound(res);
    if (!inc.toOwnerView().reopenRequested) return bad(res, 'The reporter has not asked to reopen this report.');

    inc.status = 'In Review'; // the model records the timeline step and clears resolvedAt
    await inc.save();
    await audit(inc, req.user, 'reopen', { from: 'Resolved', to: 'In Review' });
    await tellReporter(inc, 'report_status');
    await inc.populate(POP_ADMIN);
    res.json({ success: true, message: 'Report reopened.', incident: inc.toAdminView() });
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ acknowledgment receipt
// GET /api/incidents/:referenceId/receipt.pdf   the reporter only
router.get('/:referenceId/receipt.pdf', requireRole('student', 'staff'), async (req, res, next) => {
  try {
    const ref = str(req.params.referenceId).trim().toUpperCase();
    const inc = REF_RE.test(ref) ? await Incident.findOne({ referenceId: ref, reporter: req.user._id }) : null;
    if (!inc) return notFound(res);

    const pdf = await buildReceiptPdf(inc, req.user.name);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${inc.referenceId}-receipt.pdf"`,
      'Cache-Control': 'private, no-store',
    });
    res.send(pdf);
  } catch (err) { next(err); }
});

// ------------------------------------------------------------------ internal notes + audit log
const MAX_NOTES = 3; // active notes per report, so the board cannot be flooded
const entryView = (e) => ({ id: String(e._id), type: e.type, by: e.byName, role: e.byRole, text: e.text, from: e.from, to: e.to, at: e.createdAt });

// A failed log must never fail the action that is already saved.
async function audit(inc, user, type, extra = {}) {
  try {
    return await AuditLog.create({ incident: inc._id, type, by: user._id, byName: user.name, byRole: user.role, ...extra });
  } catch (e) {
    console.error('Could not write audit log:', e.message);
    return null;
  }
}

// Admin: any report. Staff: only a report assigned to them. Students never reach these routes.
async function findForNotes(req) {
  const ref = str(req.params.referenceId).trim().toUpperCase();
  if (!REF_RE.test(ref)) return null;
  const filter = { referenceId: ref };
  if (req.user.role !== 'admin') filter.assignedTo = req.user._id;
  return Incident.findOne(filter);
}

// GET: notes for admin and assigned staff; the change history only for admin.
router.get('/:referenceId/notes', requireRole('admin', 'staff'), async (req, res, next) => {
  try {
    const inc = await findForNotes(req);
    if (!inc) return notFound(res);
    const filter = { incident: inc._id };
    if (req.user.role !== 'admin') filter.type = 'note';
    const docs = await AuditLog.find(filter).sort({ createdAt: -1 }).limit(200);
    const me = String(req.user._id);
    const notes = docs.filter((d) => d.type === 'note' && !d.deletedAt).map((d) => ({ ...entryView(d), mine: String(d.by) === me }));
    const history = req.user.role !== 'admin' ? [] : docs
      .filter((d) => d.type !== 'note' || d.deletedAt)
      .map((d) => (d.type === 'note' ? { ...entryView(d), type: 'note removed', to: d.text } : entryView(d)));
    res.json({ success: true, notes, history });
  } catch (err) { next(err); }
});

router.post('/:referenceId/notes', requireRole('admin', 'staff'), async (req, res, next) => {
  try {
    const text = str(req.body?.text).trim();
    if (!text) return bad(res, 'Write the note first.');
    if (text.length > 500) return bad(res, 'Note must be 500 characters or fewer.');
    const inc = await findForNotes(req);
    if (!inc) return notFound(res);
    const active = await AuditLog.countDocuments({ incident: inc._id, type: 'note', deletedAt: null });
    if (active >= MAX_NOTES) return bad(res, 'Please close previous sticky notes.');
    const entry = await AuditLog.create({ incident: inc._id, type: 'note', by: req.user._id, byName: req.user.name, byRole: req.user.role, text });
    const note = entryView(entry);
    const event = { referenceId: inc.referenceId, note };
    try {
      emitToAdmins('note:new', event);
      if (inc.assignedTo) await emitToUser(inc.assignedTo, 'note:new', event);
    } catch (e) { console.error('Could not push note:', e.message); }
    res.status(201).json({ success: true, message: 'Note added.', note: { ...note, mine: true } });
  } catch (err) { next(err); }
});

// Only the writer can remove a note.
router.delete('/:referenceId/notes/:noteId', requireRole('admin', 'staff'), async (req, res, next) => {
  try {
    const inc = await findForNotes(req);
    const id = str(req.params.noteId);
    if (!inc || !/^[a-f0-9]{24}$/i.test(id)) return notFound(res);
    const entry = await AuditLog.findOneAndUpdate(
      { _id: id, incident: inc._id, type: 'note', by: req.user._id, deletedAt: null },
      { $set: { deletedAt: new Date() } }
    );
    if (!entry) return bad(res, 'You can only remove your own note.');
    const event = { referenceId: inc.referenceId, removedId: id };
    try {
      emitToAdmins('note:new', event);
      if (inc.assignedTo) await emitToUser(inc.assignedTo, 'note:new', event);
    } catch (e) { console.error('Could not push note removal:', e.message); }
    res.json({ success: true, message: 'Note removed.' });
  } catch (err) { next(err); }
});

module.exports = router;