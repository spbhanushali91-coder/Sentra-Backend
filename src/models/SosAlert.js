const mongoose = require('mongoose');
const Counter = require('./Counter');

// ---------------------------------------------------------------------------------------------
// SENTRA SOS / EMERGENCY CASE MODEL
//
// Status flow:
// sent -> acknowledged -> resolved
// sent -> acknowledged -> closed_unconfirmed
// sent / acknowledged -> cancelled (only after Admin approval)
//
// Every important action is stored in the events timeline.
// ---------------------------------------------------------------------------------------------

const STATUSES = [
  'sent',
  'acknowledged',
  'resolved',
  'closed_unconfirmed',
  'cancelled',
];

const OPEN_STATUSES = ['sent', 'acknowledged'];

const PRIORITIES = ['Critical', 'High', 'Moderate'];

const EVENT_TYPES = [
  'received',
  'repeat_press',
  'seen',
  'call_student',
  'call_security',
  'student_safe',
  'student_cancelled',
  'reminder',
  'resolved',
  'closed_unconfirmed',

  'staff_assigned',
  'staff_reassigned',
  'staff_acknowledged',
  'help_approaching',
  'staff_arrived',
  'arrival_confirmed',
  'arrival_disputed',
  'call_staff',
  'call_admin',

  'priority_set',

  'cancellation_requested',
  'cancellation_approved',
  'cancellation_rejected',

  'problem_solved_submitted',

  'gps_updated',
  'staff_nearby',
];

const LOGGABLE_CALLS = [
  'call_student',
  'call_security',
  'call_staff',
  'call_admin',
];

const STAGES = [
  'assigned',
  'accepted',
  'approaching',
  'arrived',
  'confirmed',
  'disputed',
];

const STAFF_STEPS = {
  accept: {
    from: ['assigned'],
    to: 'accepted',
    at: 'acceptedAt',
    event: 'staff_acknowledged',
  },

  approaching: {
    from: ['accepted', 'disputed'],
    to: 'approaching',
    at: 'approachingAt',
    event: 'help_approaching',
  },

  arrived: {
    from: ['accepted', 'approaching', 'disputed'],
    to: 'arrived',
    at: 'arrivedAt',
    event: 'staff_arrived',
  },
};

const SOS_PREFIX = 'SOS';
const MAX_EVENTS = 200;
const NOTE_MAX = 300;
const MAX_GPS = 300; // newest GPS points kept per case (the first location stays in `location`)

// GPS proximity is only a signal, never proof that the staff member has arrived.
const NEARBY_METERS = Number(process.env.SOS_NEARBY_METERS) > 0 ? Number(process.env.SOS_NEARBY_METERS) : 50;
const MAX_ACCURACY_METERS = 50; // a vaguer GPS reading is ignored for proximity
const STAFF_FRESH_MS = 2 * 60 * 1000;
const STUDENT_FRESH_MS = 5 * 60 * 1000;
const NEARBY_STAGES = ['accepted', 'approaching', 'arrived', 'disputed'];

const clean = (value, max = NOTE_MAX) =>
  typeof value === 'string' ? value.trim().slice(0, max) : '';

const idOf = (value) =>
  value ? String(value._id || value.id || value) : null;

function makeEvent(type, who = {}, at = new Date()) {
  if (!EVENT_TYPES.includes(type)) {
    throw new Error(`Unknown SOS event type: ${type}`);
  }

  return {
    type,
    actor: who.id || null,
    actorName: clean(who.name, 80),
    note: clean(who.note),
    at,
  };
}

const pushEvent = (event) => ({
  events: {
    $each: [event],
    $slice: -MAX_EVENTS,
  },
});

// ---------------------------------------------------------------------------------------------
// LOCATION SCHEMA
// ---------------------------------------------------------------------------------------------

const locationSchema = new mongoose.Schema(
  {
    lat: {
      type: Number,
      required: true,
      min: -90,
      max: 90,
    },

    lng: {
      type: Number,
      required: true,
      min: -180,
      max: 180,
    },

    accuracy: {
      type: Number,
      min: 0,
      max: 100000,
      default: null,
    },
  },
  { _id: false }
);

// ---------------------------------------------------------------------------------------------
// GPS HISTORY
// Records student and assigned staff locations during an active emergency.
// ---------------------------------------------------------------------------------------------

const gpsRecordSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    role: {
      type: String,
      enum: ['student', 'staff'],
      required: true,
    },

    lat: {
      type: Number,
      required: true,
      min: -90,
      max: 90,
    },

    lng: {
      type: Number,
      required: true,
      min: -180,
      max: 180,
    },

    accuracy: {
      type: Number,
      min: 0,
      max: 100000,
      default: null,
    },

    recordedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

// ---------------------------------------------------------------------------------------------
// EVENT / TIMELINE SCHEMA
// ---------------------------------------------------------------------------------------------

const eventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: {
        values: EVENT_TYPES,
        message: 'Invalid SOS event type.',
      },
      required: true,
    },

    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    actorName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    note: {
      type: String,
      trim: true,
      maxlength: NOTE_MAX,
      default: '',
    },

    at: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

// ---------------------------------------------------------------------------------------------
// STAFF ASSIGNMENT SCHEMA
// ---------------------------------------------------------------------------------------------

const assignmentSchema = new mongoose.Schema(
  {
    staff: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    staffName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    stage: {
      type: String,
      enum: STAGES,
      default: 'assigned',
    },

    assignedAt: {
      type: Date,
      default: Date.now,
    },

    acceptedAt: {
      type: Date,
      default: null,
    },

    approachingAt: {
      type: Date,
      default: null,
    },

    arrivedAt: {
      type: Date,
      default: null,
    },

    confirmedAt: {
      type: Date,
      default: null,
    },

    nearbyAt: {
      type: Date,
      default: null, // GPS first showed this staff member close to the student
    },
  },
  { _id: false }
);

// ---------------------------------------------------------------------------------------------
// CANCELLATION REQUEST SCHEMA
// Student requests cancellation. Admin must review it.
// ---------------------------------------------------------------------------------------------

const cancellationSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ['none', 'pending', 'approved', 'rejected'],
      default: 'none',
    },

    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },

    requestedAt: {
      type: Date,
      default: null,
    },

    reviewedAt: {
      type: Date,
      default: null,
    },

    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    reviewerName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    decisionNote: {
      type: String,
      trim: true,
      maxlength: NOTE_MAX,
      default: '',
    },
  },
  { _id: false }
);

// ---------------------------------------------------------------------------------------------
// PROBLEM SOLVED RESPONSE SCHEMA
// Each submission is retained as a separate record.
// ---------------------------------------------------------------------------------------------

const problemSolvedSchema = new mongoose.Schema(
  {
    description: {
      type: String,
      required: true,
      trim: true,
      minlength: 3,
      maxlength: 1500,
    },

    outcome: {
      type: String,
      enum: ['fully_solved', 'partially_solved', 'not_solved'],
      required: true,
    },

    helpReceived: {
      type: Boolean,
      required: true,
    },

    furtherAssistance: {
      type: Boolean,
      required: true,
    },

    submittedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

// ---------------------------------------------------------------------------------------------
// MAIN SOS SCHEMA
// ---------------------------------------------------------------------------------------------

const sosSchema = new mongoose.Schema(
  {
    referenceId: {
      type: String,
      required: true,
      immutable: true,
    },

    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    status: {
      type: String,
      enum: {
        values: STATUSES,
        message: 'Invalid SOS status.',
      },
      default: 'sent',
    },

    // Optional: in an emergency one tap must be enough.
    description: { type: String, default: '', trim: true, maxlength: 1500 },

    // An ID the student app makes once per emergency and sends again on a retry, so a lost
    // response never creates a second case. Left out by older app versions.
    clientRequestId: {
      type: String,
      trim: true,
      maxlength: 64,
    },

    // Set manually by Admin. No automatic priority calculation.
    priority: {
      type: String,
      enum: {
        values: PRIORITIES,
        message: 'Invalid emergency priority.',
      },
      default: null,
    },

    prioritySetBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    prioritySetAt: {
      type: Date,
      default: null,
    },

    // Initial student location, if shared.
    location: {
      type: locationSchema,
      default: undefined,
    },

    place: {
      type: String,
      trim: true,
      maxlength: 200,
      default: '',
    },

    // Historical GPS records for the emergency.
    gpsHistory: {
      type: [gpsRecordSchema],
      default: [],
    },

    deliveredTo: {
      type: Number,
      min: 0,
      default: 0,
    },

    // Admin acknowledgement.
    ackAt: {
      type: Date,
      default: null,
    },

    ackBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    ackByName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    // Legacy cancellation timestamp.
    cancelledAt: {
      type: Date,
      default: null,
    },

    // Student safety response.
    studentSafeAt: {
      type: Date,
      default: null,
    },

    // Admin-reviewed cancellation workflow.
    cancellation: {
      type: cancellationSchema,
      default: () => ({}),
    },

    // Student Problem Solved submission history.
    problemSolvedResponses: {
      type: [problemSolvedSchema],
      default: [],
    },

    repeatCount: {
      type: Number,
      min: 0,
      default: 0,
    },

    // Final closure.
    closedAt: {
      type: Date,
      default: null,
    },

    closedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },

    closedByName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    closeNote: {
      type: String,
      trim: true,
      maxlength: NOTE_MAX,
      default: '',
    },

    // Server-side reminders.
    lastReminderAt: {
      type: Date,
      default: null,
    },

    reminderCount: {
      type: Number,
      min: 0,
      default: 0,
    },

    // Set once when admins are emailed about an SOS nobody accepted.
    adminEmailSentAt: {
      type: Date,
      default: null,
    },
        
    // Current assigned staff member.
    assignment: {
      type: assignmentSchema,
      default: undefined,
    },

    // Complete emergency timeline.
    events: {
      type: [eventSchema],
      default: [],
    },
  },
  { timestamps: true }
);

// ---------------------------------------------------------------------------------------------
// INDEXES
// ---------------------------------------------------------------------------------------------

sosSchema.index({ referenceId: 1 }, { unique: true });
sosSchema.index({ student: 1, createdAt: -1 });
sosSchema.index({ status: 1, createdAt: -1 });
sosSchema.index({ 'assignment.staff': 1, status: 1 });
sosSchema.index({ priority: 1, status: 1 });
sosSchema.index(
  { student: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } }
);

// ---------------------------------------------------------------------------------------------
// INITIAL TIMELINE EVENT
// ---------------------------------------------------------------------------------------------

sosSchema.pre('validate', function () {
  if (this.isNew && (!this.events || this.events.length === 0)) {
    this.events = [
      makeEvent('received', { id: this.student }),
    ];
  }
});

// ---------------------------------------------------------------------------------------------
// STATIC CONSTANTS
// ---------------------------------------------------------------------------------------------

sosSchema.statics.STATUSES = STATUSES;
sosSchema.statics.OPEN_STATUSES = OPEN_STATUSES;
sosSchema.statics.EVENT_TYPES = EVENT_TYPES;
sosSchema.statics.PRIORITIES = PRIORITIES;

// ---------------------------------------------------------------------------------------------
// SOS REFERENCE GENERATOR
// ---------------------------------------------------------------------------------------------

sosSchema.statics.nextReferenceId = async function (date = new Date()) {
  const year = date.getFullYear();
  const number = await Counter.next(`sos-${year}`);

  return `${SOS_PREFIX}-${year}-${String(number).padStart(6, '0')}`;
};

// ---------------------------------------------------------------------------------------------
// ADMIN: ACCEPT / MARK AS SEEN
// ---------------------------------------------------------------------------------------------

sosSchema.statics.acknowledge = function (
  id,
  adminId,
  now = new Date(),
  adminName = ''
) {
  return this.findOneAndUpdate(
    {
      _id: id,
      status: 'sent',
    },
    {
      $set: {
        status: 'acknowledged',
        ackAt: now,
        ackBy: adminId,
        ackByName: clean(adminName, 80),
      },

      $push: pushEvent(
        makeEvent('seen', { id: adminId, name: adminName }, now)
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// LEGACY DIRECT CANCELLATION
// Kept for compatibility. New student cancellation workflow must use requestCancellation().
// ---------------------------------------------------------------------------------------------

sosSchema.statics.cancel = function (
  id,
  studentId,
  now = new Date()
) {
  return this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: { $in: OPEN_STATUSES },
    },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: now,
      },

      $push: pushEvent(
        makeEvent('student_cancelled', { id: studentId }, now)
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// LEGACY I'M OKAY ACTION
// Retained for compatibility with the existing route.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.studentOkay = async function (
  id,
  studentId,
  now = new Date()
) {
  const cancelled = await this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: 'sent',
    },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: now,
      },

      $push: pushEvent(
        makeEvent('student_cancelled', { id: studentId }, now)
      ),
    },
    { new: true }
  );

  if (cancelled) {
    return { alert: cancelled, outcome: 'cancelled' };
  }

  const safe = await this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: 'acknowledged',
      studentSafeAt: null,
    },
    {
      $set: {
        studentSafeAt: now,
      },

      $push: pushEvent(
        makeEvent('student_safe', { id: studentId }, now)
      ),
    },
    { new: true }
  );

  if (safe) {
    return { alert: safe, outcome: 'safe' };
  }

  const mine = await this.findOne({
    _id: id,
    student: studentId,
  });

  if (
    mine &&
    (mine.status === 'cancelled' || mine.studentSafeAt)
  ) {
    return { alert: mine, outcome: 'already' };
  }

  return null;
};

// ---------------------------------------------------------------------------------------------
// STUDENT: REQUEST CANCELLATION
// Does NOT close the SOS.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.requestCancellation = function (
  id,
  studentId,
  reason,
  now = new Date()
) {
  const text = clean(reason, 500);

  if (text.length < 3) {
    return Promise.resolve(null);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: { $in: OPEN_STATUSES },
      'cancellation.status': { $in: ['none', 'rejected'] },
    },
    {
      $set: {
        cancellation: {
          status: 'pending',
          reason: text,
          requestedAt: now,
          reviewedAt: null,
          reviewedBy: null,
          reviewerName: '',
          decisionNote: '',
        },
      },

      $push: pushEvent(
        makeEvent(
          'cancellation_requested',
          { id: studentId, note: text },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// ADMIN: APPROVE OR REJECT CANCELLATION
// ---------------------------------------------------------------------------------------------

sosSchema.statics.reviewCancellation = function (
  id,
  admin,
  decision,
  note = '',
  now = new Date()
) {
  if (!['approved', 'rejected'].includes(decision)) {
    return Promise.resolve(null);
  }

  const approved = decision === 'approved';
  const eventType = approved
    ? 'cancellation_approved'
    : 'cancellation_rejected';

  const update = {
    'cancellation.status': decision,
    'cancellation.reviewedAt': now,
    'cancellation.reviewedBy': admin.id,
    'cancellation.reviewerName': clean(admin.name, 80),
    'cancellation.decisionNote': clean(note),
  };

  if (approved) {
    update.status = 'cancelled';
    update.cancelledAt = now;
    update.closedAt = now;
    update.closedBy = admin.id;
    update.closedByName = clean(admin.name, 80);
    update.closeNote = clean(note);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      status: { $in: OPEN_STATUSES },
      'cancellation.status': 'pending',
    },
    {
      $set: update,

      $push: pushEvent(
        makeEvent(
          eventType,
          {
            id: admin.id,
            name: admin.name,
            note,
          },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// ADMIN: SET MANUAL PRIORITY
// ---------------------------------------------------------------------------------------------

sosSchema.statics.setPriority = function (
  id,
  admin,
  priority,
  now = new Date()
) {
  if (!PRIORITIES.includes(priority)) {
    return Promise.resolve(null);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      status: { $in: OPEN_STATUSES },
    },
    {
      $set: {
        priority,
        prioritySetBy: admin.id,
        prioritySetAt: now,
      },

      $push: pushEvent(
        makeEvent(
          'priority_set',
          {
            id: admin.id,
            name: admin.name,
            note: priority,
          },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// STUDENT: SUBMIT / UPDATE PROBLEM SOLVED RESPONSE
// Every submission is appended. Previous submissions are preserved.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.submitProblemSolved = function (
  id,
  studentId,
  response,
  now = new Date()
) {
  if (
    !response ||
    typeof response.description !== 'string' ||
    response.description.trim().length < 3 ||
    !['fully_solved', 'partially_solved', 'not_solved'].includes(response.outcome) ||
    typeof response.helpReceived !== 'boolean' ||
    typeof response.furtherAssistance !== 'boolean'
  ) {
    return Promise.resolve(null);
  }

  const submission = {
    description: response.description.trim().slice(0, 1500),
    outcome: response.outcome,
    helpReceived: response.helpReceived,
    furtherAssistance: response.furtherAssistance,
    submittedAt: now,
  };

  const eventNote = [
    `Outcome: ${submission.outcome}`,
    `Help received: ${submission.helpReceived ? 'Yes' : 'No'}`,
    `Further assistance: ${submission.furtherAssistance ? 'Yes' : 'No'}`,
  ].join(' | ');

  return this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: { $in: OPEN_STATUSES },
    },
    {
      $push: {
        problemSolvedResponses: submission,
        ...pushEvent(
          makeEvent(
            'problem_solved_submitted',
            {
              id: studentId,
              note: eventNote,
            },
            now
          )
        ),
      },
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// GPS PROXIMITY
// ---------------------------------------------------------------------------------------------

// Distance between two coordinates in metres (haversine).
function metresBetween(a, b) {
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;

  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const precise = (point) => point.accuracy == null || point.accuracy <= MAX_ACCURACY_METERS;

// Distance from the assigned staff member to the student in metres, or null when the readings
// are missing, old or too vague to say.
function staffDistance(sos, now) {
  const assignment = sos.assignment;
  if (!assignment || !assignment.staff) return null;

  const staffId = idOf(assignment.staff);
  const records = [...(sos.gpsHistory || [])];
  const latest = (test) => records.filter(test).pop();
  const age = (record) => now - new Date(record.recordedAt);

  const staff = latest((r) => r.role === 'staff' && idOf(r.user) === staffId);
  if (!staff || age(staff) > STAFF_FRESH_MS || !precise(staff)) return null;

  // The student's latest live point; without one, the location sent with the SOS.
  const live = latest((r) => r.role === 'student');
  const student = live && age(live) <= STUDENT_FRESH_MS ? live : sos.location;
  if (!student || !precise(student)) return null;

  return metresBetween(student, staff);
}

// Records "staff is nearby" once per assignment. Returns the updated row, or the row given.
async function markNearby(model, sos, now) {
  const assignment = sos && sos.assignment;
  if (!assignment || assignment.nearbyAt || !NEARBY_STAGES.includes(assignment.stage)) return sos;

  const distance = staffDistance(sos, now);
  if (distance === null || distance > NEARBY_METERS) return sos;

  const updated = await model.findOneAndUpdate(
    {
      _id: sos._id,
      status: { $in: OPEN_STATUSES },
      'assignment.staff': idOf(assignment.staff),
      'assignment.nearbyAt': null,
    },
    {
      $set: { 'assignment.nearbyAt': now },
      $push: pushEvent(
        makeEvent('staff_nearby', { note: `GPS: about ${Math.round(distance)} m away` }, now)
      ),
    },
    { new: true }
  );

  return updated || sos;
}

// ---------------------------------------------------------------------------------------------
// GPS: SAVE LOCATION RECORD
//
// Student: only their own active SOS.
// Staff: only the SOS currently assigned to them.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.addGpsRecord = function (
  id,
  userId,
  role,
  coordinates,
  now = new Date()
) {
  if (
    !coordinates ||
    !Number.isFinite(coordinates.lat) ||
    !Number.isFinite(coordinates.lng) ||
    coordinates.lat < -90 ||
    coordinates.lat > 90 ||
    coordinates.lng < -180 ||
    coordinates.lng > 180 ||
    !['student', 'staff'].includes(role)
  ) {
    return Promise.resolve(null);
  }

  const filter = {
    _id: id,
    status: { $in: OPEN_STATUSES },
  };

  if (role === 'student') {
    filter.student = userId;
  } else {
    filter['assignment.staff'] = userId;
  }

  const record = {
    user: userId,
    role,
    lat: coordinates.lat,
    lng: coordinates.lng,
    accuracy: Number.isFinite(coordinates.accuracy)
      ? coordinates.accuracy
      : null,
    recordedAt: now,
  };

  const points = { $each: [record], $slice: -MAX_GPS };

  // The timeline gets ONE entry, when this person first shares a location. Later points only go to
  // gpsHistory, so they cannot push real events out of the timeline or delay the reminders.
  return this.findOneAndUpdate(
    { ...filter, events: { $not: { $elemMatch: { type: 'gps_updated', actor: userId } } } },
    {
      $push: {
        gpsHistory: points,
        ...pushEvent(
          makeEvent(
            'gps_updated',
            { id: userId, name: role, note: `${role} location sharing started` },
            now
          )
        ),
      },
    },
    { new: true }
  ).then(
    (first) =>
      first ||
      this.findOneAndUpdate(filter, { $push: { gpsHistory: points } }, { new: true })
  )
    .then((saved) => markNearby(this, saved, now));
};

// ---------------------------------------------------------------------------------------------
// ADMIN: FINAL RESOLUTION
// The student response never closes the emergency automatically.
// Admin performs the final resolution.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.resolve = function (
  id,
  admin,
  note = '',
  now = new Date()
) {
  return this.findOneAndUpdate(
    {
      _id: id,
      status: 'acknowledged',
    },
    {
      $set: {
        status: 'resolved',
        closedAt: now,
        closedBy: admin.id,
        closedByName: clean(admin.name, 80),
        closeNote: clean(note),
      },

      $push: pushEvent(
        makeEvent(
          'resolved',
          {
            ...admin,
            note,
          },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// ADMIN: CLOSE WITHOUT STUDENT CONFIRMATION
// A written note is mandatory.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.closeUnconfirmed = function (
  id,
  admin,
  note,
  now = new Date()
) {
  const text = clean(note);

  if (!text) {
    return Promise.resolve(null);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      status: 'acknowledged',
      studentSafeAt: null,
    },
    {
      $set: {
        status: 'closed_unconfirmed',
        closedAt: now,
        closedBy: admin.id,
        closedByName: clean(admin.name, 80),
        closeNote: text,
      },

      $push: pushEvent(
        makeEvent(
          'closed_unconfirmed',
          {
            ...admin,
            note: text,
          },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// ADMIN / STAFF: LOG A CALL
// This records the action. It does not place a phone call.
// ---------------------------------------------------------------------------------------------

sosSchema.statics.logCall = function (
  id,
  type,
  actor,
  note = '',
  now = new Date()
) {
  if (!LOGGABLE_CALLS.includes(type)) {
    throw new Error(`Not a call event: ${type}`);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      status: { $in: OPEN_STATUSES },
    },
    {
      $push: pushEvent(
        makeEvent(
          type,
          {
            ...actor,
            note,
          },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// REPEAT PRESS
// ---------------------------------------------------------------------------------------------

sosSchema.statics.markRepeat = function (
  id,
  studentId,
  now = new Date()
) {
  return this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: { $in: OPEN_STATUSES },
    },
    {
      $inc: { repeatCount: 1 },

      $push: pushEvent(
        makeEvent('repeat_press', { id: studentId }, now)
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// REMINDER CLAIM
// ---------------------------------------------------------------------------------------------

sosSchema.statics.claimReminder = function (
  id,
  expectedCount,
  now = new Date()
) {
  const count =
    expectedCount === 0
      ? { $in: [0, null] }
      : expectedCount;

  return this.findOneAndUpdate(
    {
      _id: id,
      status: { $in: OPEN_STATUSES },
      reminderCount: count,
    },
    {
      $set: {
        lastReminderAt: now,
      },

      $inc: {
        reminderCount: 1,
      },

      $push: pushEvent(
        makeEvent('reminder', {}, now)
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// ADMIN: ASSIGN / REASSIGN STAFF
// ---------------------------------------------------------------------------------------------

sosSchema.statics.assignStaff = async function (
  id,
  staff,
  admin,
  now = new Date()
) {
  const open = {
    _id: id,
    status: 'acknowledged',
    studentSafeAt: null,
  };

  const update = (type) => ({
    $set: {
      assignment: {
        staff: staff.id,
        staffName: clean(staff.name, 80),
        stage: 'assigned',
        assignedAt: now,
      },
    },

    $push: pushEvent(
      makeEvent(
        type,
        {
          ...admin,
          note: staff.name,
        },
        now
      )
    ),
  });

  const first = await this.findOneAndUpdate(
    {
      ...open,
      'assignment.staff': null,
    },
    update('staff_assigned'),
    { new: true }
  );

  if (first) return first;

  return this.findOneAndUpdate(
    {
      ...open,
      'assignment.staff': { $nin: [null, staff.id] },
    },
    update('staff_reassigned'),
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// STAFF: ACCEPT / APPROACHING / ARRIVED
// ---------------------------------------------------------------------------------------------

sosSchema.statics.staffStep = function (
  id,
  staff,
  step,
  now = new Date()
) {
  if (!Object.hasOwn(STAFF_STEPS, step)) {
    throw new Error(`Unknown staff step: ${step}`);
  }

  const rule = STAFF_STEPS[step];

  return this.findOneAndUpdate(
    {
      _id: id,
      status: 'acknowledged',
      'assignment.staff': staff.id,
      'assignment.stage': { $in: rule.from },
    },
    {
      $set: {
        'assignment.stage': rule.to,
        [`assignment.${rule.at}`]: now,
      },

      $push: pushEvent(
        makeEvent(rule.event, staff, now)
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// STUDENT: CONFIRM OR DISPUTE STAFF ARRIVAL
// ---------------------------------------------------------------------------------------------

sosSchema.statics.answerArrival = function (
  id,
  studentId,
  arrived,
  now = new Date()
) {
  if (typeof arrived !== 'boolean') {
    return Promise.resolve(null);
  }

  return this.findOneAndUpdate(
    {
      _id: id,
      student: studentId,
      status: 'acknowledged',

      'assignment.stage': {
        $in: arrived
          ? ['arrived', 'disputed']
          : ['arrived'],
      },
    },
    {
      $set: arrived
        ? {
            'assignment.stage': 'confirmed',
            'assignment.confirmedAt': now,
          }
        : {
            'assignment.stage': 'disputed',
          },

      $push: pushEvent(
        makeEvent(
          arrived ? 'arrival_confirmed' : 'arrival_disputed',
          { id: studentId },
          now
        )
      ),
    },
    { new: true }
  );
};

// ---------------------------------------------------------------------------------------------
// STAFF: LIST THEIR OPEN ASSIGNMENTS
// ---------------------------------------------------------------------------------------------

sosSchema.statics.listOpenForStaff = function (staffId) {
  return this.find({
    'assignment.staff': staffId,
    status: { $in: OPEN_STATUSES },
  })
    .sort({ createdAt: -1 })
    .limit(20);
};

// ---------------------------------------------------------------------------------------------
// ADMIN: LIST OPEN SOS CASES
// ---------------------------------------------------------------------------------------------

sosSchema.statics.listOpen = function (limit = 50) {
  return this.find({
    status: { $in: OPEN_STATUSES },
  })
    .sort({ createdAt: -1 })
    .limit(limit);
};

// ---------------------------------------------------------------------------------------------
// STUDENT: GET MOST RECENT SOS
// ---------------------------------------------------------------------------------------------

sosSchema.statics.latestFor = function (studentId) {
  return this.findOne({
    student: studentId,
  }).sort({ createdAt: -1 });
};

// ---------------------------------------------------------------------------------------------
// RESPONSE HELPERS
// ---------------------------------------------------------------------------------------------

function staffCard(assignment) {
  if (!assignment || !assignment.staff) return null;

  return {
    id: idOf(assignment.staff),
    name: assignment.staffName,
    phone: assignment.staff.phone || '',
    stage: assignment.stage,
    assignedAt: assignment.assignedAt,
    acceptedAt: assignment.acceptedAt,
    approachingAt: assignment.approachingAt,
    arrivedAt: assignment.arrivedAt,
    confirmedAt: assignment.confirmedAt,
    nearbyAt: assignment.nearbyAt,
  };
}

function studentCard(student, open) {
  if (!student || !student.name) return null;

  const card = {
    id: String(student._id || student.id),
    name: student.name,
  };

  if (open) {
    Object.assign(card, {
      phone: student.phone || '',
      rollNo: student.rollNo || '',
      department: student.department || '',
      year: student.year || '',
    });
  }

  return card;
}

function gpsCards(records = []) {
  return records.map((record) => ({
    id: String(record._id),
    user: idOf(record.user),
    role: record.role,
    lat: record.lat,
    lng: record.lng,
    accuracy: record.accuracy,
    recordedAt: record.recordedAt,
  }));
}

function problemSolvedCards(records = []) {
  return records.map((record) => ({
    id: String(record._id),
    description: record.description,
    outcome: record.outcome,
    helpReceived: record.helpReceived,
    furtherAssistance: record.furtherAssistance,
    submittedAt: record.submittedAt,
  }));
}

function cancellationCard(cancellation) {
  if (!cancellation) {
    return {
      status: 'none',
      reason: '',
      requestedAt: null,
      reviewedAt: null,
      reviewedBy: null,
      reviewerName: '',
      decisionNote: '',
    };
  }

  return {
    status: cancellation.status || 'none',
    reason: cancellation.reason || '',
    requestedAt: cancellation.requestedAt || null,
    reviewedAt: cancellation.reviewedAt || null,
    reviewedBy: idOf(cancellation.reviewedBy),
    reviewerName: cancellation.reviewerName || '',
    decisionNote: cancellation.decisionNote || '',
  };
}

// ---------------------------------------------------------------------------------------------
// STUDENT RESPONSE
// No admin identities, admin notes or GPS coordinates are exposed here.
// ---------------------------------------------------------------------------------------------

sosSchema.methods.toStudent = function () {
  return {
    id: String(this._id),
    ref: this.referenceId,
    status: this.status,

    description: this.description,

    createdAt: this.createdAt,
    ackAt: this.ackAt,
    cancelledAt: this.cancelledAt,
    safeAt: this.studentSafeAt,
    closedAt: this.closedAt,

    adminsOnline: this.deliveredTo > 0,
    sharedLocation: !!this.location,

    priority: this.priority,

    cancellation: cancellationCard(this.cancellation),

    problemSolvedResponses: problemSolvedCards(
      this.problemSolvedResponses
    ),

    staff: OPEN_STATUSES.includes(this.status)
      ? staffCard(this.assignment)
      : null,
  };
};

// ---------------------------------------------------------------------------------------------
// ADMIN RESPONSE
// ---------------------------------------------------------------------------------------------

sosSchema.methods.toAdmin = function (student) {
  const s = student || this.student;

  const handledById = idOf(this.ackBy);
  const closedById = idOf(this.closedBy);

  return {
    id: String(this._id),
    ref: this.referenceId,
    status: this.status,

    description: this.description,
    priority: this.priority,

    prioritySetBy: idOf(this.prioritySetBy),
    prioritySetAt: this.prioritySetAt,

    student: studentCard(
      s,
      OPEN_STATUSES.includes(this.status)
    ),

    staff: staffCard(this.assignment),

    place: this.place,

    location: this.location
      ? {
          lat: this.location.lat,
          lng: this.location.lng,
          accuracy: this.location.accuracy,
        }
      : null,

    gpsHistory: gpsCards(this.gpsHistory),

    cancellation: cancellationCard(this.cancellation),

    problemSolvedResponses: problemSolvedCards(
      this.problemSolvedResponses
    ),

    createdAt: this.createdAt,
    ackAt: this.ackAt,

    handledBy: handledById
      ? {
          id: handledById,
          name: this.ackByName || '',
        }
      : null,

    cancelledAt: this.cancelledAt,
    studentSafeAt: this.studentSafeAt,

    repeatCount: this.repeatCount || 0,

    closedAt: this.closedAt,

    closedBy: closedById
      ? {
          id: closedById,
          name: this.closedByName || '',
        }
      : null,

    closeNote: this.closeNote || '',

    reminderCount: this.reminderCount || 0,

    events: (this.events || []).map((event) => ({
      type: event.type,
      by: event.actorName || '',
      note: event.note || '',
      at: event.at,
    })),
  };
};

// ---------------------------------------------------------------------------------------------
// STAFF RESPONSE
// Only the staff member assigned to this case should receive this response.
// ---------------------------------------------------------------------------------------------

sosSchema.methods.toStaff = function () {
  const open = OPEN_STATUSES.includes(this.status);

  return {
    id: String(this._id),
    ref: this.referenceId,
    status: this.status,

    description: open ? this.description : '',

    student: studentCard(this.student, open),

    place: open ? this.place : '',

    location:
      open && this.location
        ? {
            lat: this.location.lat,
            lng: this.location.lng,
            accuracy: this.location.accuracy,
          }
        : null,

    createdAt: this.createdAt,
    studentSafeAt: this.studentSafeAt,

    staff: staffCard(this.assignment),

    // Lets the assigned staff see the student's "Problem Solved" answer.
    problemSolvedResponses: open
      ? problemSolvedCards(this.problemSolvedResponses)
      : [],
  };
};

// ---------------------------------------------------------------------------------------------

module.exports = mongoose.model('SosAlert', sosSchema);
