const mongoose = require('mongoose');
const Counter = require('./Counter');
const { CATEGORIES, STATUSES, REFERENCE_PREFIX } = require('../config/constants');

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
    status: { type: String, enum: { values: STATUSES, message: 'Invalid status.' }, default: 'Pending' },
    assignee: { type: String, trim: true, maxlength: 120, default: '' }, // OLD free-text name; kept so existing reports don't break
    // --- real assignment (admin -> staff) ---
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    assignedAt: { type: Date, default: null },
    outcome: { type: String, trim: true, maxlength: 2000, default: '' },
    attachment: { type: attachmentSchema, default: undefined },
  },
  { timestamps: true }
);

incidentSchema.index({ referenceId: 1 }, { unique: true });
incidentSchema.index({ reporter: 1, createdAt: -1 });
incidentSchema.index({ status: 1, category: 1, createdAt: -1 });
incidentSchema.index({ assignedTo: 1, status: 1, assignedAt: -1 }); // staff "my tasks" list

incidentSchema.statics.nextReferenceId = async function (date = new Date()) {
  const year = date.getFullYear();
  const n = await Counter.next(`incident-${year}`);
  return `${REFERENCE_PREFIX}-${year}-${String(n).padStart(6, '0')}`;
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
  createdAt: i.createdAt, updatedAt: i.updatedAt, // updatedAt: screens show "Updated 2h ago"
});

// Reporter ka apna view
incidentSchema.methods.toOwnerView = function () {
  return { ...base(this), reporter: String(this.reporter._id || this.reporter) };
};

// Admin view: anonymous ho to reporter ka naam/id bilkul nahi jata
incidentSchema.methods.toAdminView = function () {
  const view = base(this);
  view.who = this.anonymous ? null : this.reporter?.name || null;
  view.assignedTo = this.assignedTo ? String(this.assignedTo._id || this.assignedTo) : null; // for the admin's staff dropdown
  view.assignedAt = this.assignedAt;
  return view;
};

// Task view: what the ASSIGNED staff member sees. Anonymous reporter stays hidden here too.
incidentSchema.methods.toTaskView = function () {
  const view = base(this);
  view.who = this.anonymous ? null : this.reporter?.name || null;
  view.assignedAt = this.assignedAt;
  view.assignedBy = this.assignedBy?.name || null;
  return view;
};

module.exports = mongoose.model('Incident', incidentSchema);