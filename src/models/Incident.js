const mongoose = require('mongoose');
const Counter = require('./Counter');
const { CATEGORIES, STATUSES, REFERENCE_PREFIX, SLA_HOURS, priorityOf } = require('../config/constants');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const attachmentSchema = new mongoose.Schema(
  {
    originalName: { type: String, trim: true, maxlength: 255 }, // shown to the reporter/admin; never sent to Cloudinary
    mimeType: {
      type: String,
      validate: { validator: (v) => /^image\//.test(v) || v === 'application/pdf', message: 'Only images or PDF allowed.' },
    },
    size: { type: Number, min: 0, max: [MAX_FILE_BYTES, 'The file must be 5 MB or smaller.'] }, // size of the ORIGINAL upload
    // --- Cloudinary reference (private "authenticated" asset) ---
    publicId: { type: String, required: true },
    resourceType: { type: String, enum: ['image', 'raw'], required: true },
    deliveryType: { type: String, enum: ['authenticated'], default: 'authenticated' },
    format: { type: String, trim: true, maxlength: 10 },
  },
  { _id: false }
);
const incidentSchema = new mongoose.Schema(
  {
    referenceId: { type: String, required: true, immutable: true },
    title: { type: String, required: [true, 'Title is required.'], trim: true, minlength: [5, 'Title must be at least 5 characters.'], maxlength: 150 },
    category: { type: String, required: [true, 'Category is required.'], enum: { values: CATEGORIES, message: 'Invalid category.' } },
    description: { type: String, required: [true, 'Description is required.'], trim: true, minlength: [20, 'Description must be at least 20 characters.'], maxlength: 5000 },
    location: { type: String, required: [true, 'Location is required.'], trim: true, maxlength: 200 },
    incidentDate: {
      type: Date, required: [true, 'Incident date is required.'],
      validate: { validator: (d) => d.getTime() <= Date.now() + 24 * 3600 * 1000, message: 'Incident date cannot be in the future.' },
    },
    incidentTime: { type: String, trim: true, match: [/^([01]\d|2[0-3]):[0-5]\d$/, 'Time must be HH:MM.'], default: '' },
    isOngoing: { type: String, trim: true, maxlength: 40, default: '' },
    isSafe: { type: String, trim: true, maxlength: 40, default: '' },
    anonymous: { type: Boolean, default: false },
    reporter: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    lastEscalatedAt: { type: Date, default: null },    
    status: { type: String, enum: { values: STATUSES, message: 'Invalid status.' }, default: 'Pending' },
    assignee: { type: String, trim: true, maxlength: 120, default: '' }, // OLD free-text name; kept so existing reports don't break
    // --- real assignment (admin -> staff) ---
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assignedAt: { type: Date, default: null },
    outcome: { type: String, trim: true, maxlength: 2000, default: '' },
    resolvedAt: { type: Date, default: null }, // set automatically when the status becomes Resolved (see pre-validate hook below)
    attachment: { type: attachmentSchema, default: undefined },
    // Evidence added after submitting (while still Pending).
    extraAttachments: { type: [attachmentSchema], default: [] },
    // Set when the reporter takes the report back. It stays in the database but is hidden everywhere.
    withdrawnAt: { type: Date, default: null },
    // The reporter's answer after a report was resolved: one per resolution (matched by resolvedAt).
    feedbacks: {
      type: [new mongoose.Schema({
        satisfied: { type: Boolean, required: true },
        comment: { type: String, trim: true, maxlength: 1000, default: '' },
        resolvedAt: { type: Date, default: null },
        at: { type: Date, default: Date.now },
      }, { _id: false })],
      default: [],
    },
    // Every status change with its time. Filled by the hook below. No names, so anonymity is not affected.
    statusHistory: {
      type: [new mongoose.Schema({ status: { type: String, enum: STATUSES }, at: Date }, { _id: false })],
      default: [],
    },
    // Follow-up thread. Only the SIDE that wrote is stored (no name, no id), so an anonymous reporter stays hidden.
    messages: {
      type: [new mongoose.Schema({
        from: { type: String, enum: ['admin', 'staff', 'reporter'], required: true },
        text: { type: String, required: true, trim: true, maxlength: 1000 },
        at: { type: Date, default: Date.now },
      }, { _id: false })],
      default: [],
    },
    // Internal chat: only admin and the assigned staff. NEVER add this to any view the reporter gets.
    internalMessages: {
      type: [new mongoose.Schema({
        from: { type: String, enum: ['admin', 'staff'], required: true },
        text: { type: String, required: true, trim: true, maxlength: 1000 },
        at: { type: Date, default: Date.now },
      }, { _id: false })],
      default: [],
    },
    // When each side last opened a chat. Messages newer than this (from another side) are unread.
    chatRead: {
      reporter: { type: Date, default: null },
      admin: { type: Date, default: null },
      staff: { type: Date, default: null },
    },
    internalRead: {
      admin: { type: Date, default: null },
      staff: { type: Date, default: null },
    },
  },
  { timestamps: true }
);

incidentSchema.index({ referenceId: 1 }, { unique: true });
incidentSchema.index({ reporter: 1, createdAt: -1 });
incidentSchema.index({ status: 1, category: 1, createdAt: -1 });
incidentSchema.index({ assignedTo: 1, status: 1, assignedAt: -1 }); // staff "my tasks" list

// resolvedAt follows the status by itself, so no route has to remember it (staff, admin, future reopen).
incidentSchema.pre('validate', function () {
  if (!this.isModified('status')) return;
  if (this.status === 'Resolved') { if (!this.resolvedAt) this.resolvedAt = new Date(); }
  else this.resolvedAt = null;
});

// statusHistory follows the status by itself too.
incidentSchema.pre('validate', function () {
  if (!this.isNew && !this.isModified('status')) return;
  // A report saved before this field existed: keep its submission time as the first step.
  if (!this.isNew && !this.statusHistory.length && this.createdAt && this.status !== 'Pending') {
    this.statusHistory.push({ status: 'Pending', at: this.createdAt });
  }
  const last = this.statusHistory[this.statusHistory.length - 1];
  if (last?.status === this.status) return;
  this.statusHistory.push({ status: this.status, at: this.isNew ? this.createdAt || new Date() : new Date() });
});

// A newly assigned staff member has not read anything yet.
incidentSchema.pre('validate', function () {
  if (this.isNew || !this.isModified('assignedTo')) return;
  this.set('chatRead.staff', null);
  this.set('internalRead.staff', null);
});

// Old reports have no history yet: show only what is really known (an unknown time stays null).
const timelineOf = (i) => {
  if (i.statusHistory?.length) return i.statusHistory.map((h) => ({ status: h.status, at: h.at }));
  const steps = [{ status: 'Pending', at: i.createdAt }];
  if (i.status !== 'Pending') steps.push({ status: i.status, at: i.status === 'Resolved' ? i.resolvedAt || null : null });
  return steps;
};

// Withdrawn reports never show up in lists, searches or counts.
incidentSchema.pre([/^find/, 'countDocuments'], function () { this.where({ withdrawnAt: null }); });
incidentSchema.pre('aggregate', function () { this.pipeline().unshift({ $match: { withdrawnAt: null } }); });

incidentSchema.statics.nextReferenceId = async function (date = new Date()) {
  const year = date.getFullYear();
  const n = await Counter.next(`incident-${year}`);
  return `${REFERENCE_PREFIX}-${year}-${String(n).padStart(6, '0')}`;
};

// Hours a PENDING report has been waiting. null once it is In Review / Resolved.
const pendingHours = (i) => (i.status === 'Pending' && i.createdAt ? (Date.now() - new Date(i.createdAt).getTime()) / 3600000 : null);

// Feedback for the CURRENT resolution only. null while open or not answered yet.
const feedbackOf = (i) => {
  if (i.status !== 'Resolved') return null;
  const f = (i.feedbacks || []).find((x) => Number(x.resolvedAt) === Number(i.resolvedAt));
  return f ? { satisfied: f.satisfied, comment: f.comment, at: f.at } : null;
};

const base = (i) => ({
  id: i.referenceId, title: i.title, category: i.category, description: i.description,
  location: i.location,
  date: i.incidentDate ? i.incidentDate.toISOString().slice(0, 10) : '',
  time: i.incidentTime, isOngoing: i.isOngoing, isSafe: i.isSafe, anon: i.anonymous,
  file: i.attachment?.originalName || '', fileType: i.attachment?.mimeType || '',
  fileSize: i.attachment?.size || 0,
  status: i.status,
  assignee: i.assignedTo?.name || i.assignee, // real staff name if assigned (needs populate), else the old text
  outcome: i.outcome,
  timeline: timelineOf(i),
  feedback: feedbackOf(i),
  reopenRequested: feedbackOf(i)?.satisfied === false,
  moreFiles: (i.extraAttachments || []).map((a, index) => ({ n: index + 1, file: a.originalName, fileType: a.mimeType, fileSize: a.size })),
  messageCount: i.messages?.length || 0,
  createdAt: i.createdAt, updatedAt: i.updatedAt, // updatedAt: screens show "Updated 2h ago"
});

// Unread messages for one side. thread: 'reporter' | 'internal', side: 'reporter' | 'admin' | 'staff'.
incidentSchema.methods.unreadCount = function (thread, side) {
  const internal = thread === 'internal';
  if (internal && side === 'reporter') return 0;
  const list = (internal ? this.internalMessages : this.messages) || [];
  const seen = (internal ? this.internalRead : this.chatRead)?.[side];
  return list.filter((m) => m.from !== side && (!seen || m.at > seen)).length;
};

// Reporter ka apna view
incidentSchema.methods.toOwnerView = function () {
  return { ...base(this), reporter: String(this.reporter._id || this.reporter) };
};

// Admin view: anonymous ho to reporter ka naam/id bilkul nahi jata
incidentSchema.methods.toAdminView = function () {
  const view = base(this);
  view.who = this.anonymous ? null : this.reporter?.name || null;
  view.priority = priorityOf(this.isSafe, this.isOngoing); // FR-06: High when not safe OR still ongoing
  view.assignedTo = this.assignedTo ? String(this.assignedTo._id || this.assignedTo) : null; // for the admin's staff dropdown
  view.assignedAt = this.assignedAt;
  // SLA fields: admin only (the student and staff views stay exactly as they were)
  const ph = pendingHours(this);
  view.pendingHours = ph === null ? null : Math.floor(ph);
  view.slaBreached = ph !== null && ph > SLA_HOURS;
  view.resolvedAt = this.resolvedAt || null;
  return view;
};

// Task view: what the ASSIGNED staff member sees. Anonymous reporter stays hidden here too.
incidentSchema.methods.toTaskView = function () {
  const view = base(this);
  view.who = this.anonymous ? null : this.reporter?.name || null;
  view.priority = priorityOf(this.isSafe, this.isOngoing);
  view.assignedAt = this.assignedAt;
  view.assignedBy = this.assignedBy?.name || null;
  return view;
};

module.exports = mongoose.model('Incident', incidentSchema);