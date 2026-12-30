const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Notification = require('../models/Notification');
const SosAlert = require('../models/SosAlert');
const { sendMail, templates } = require('./email');
// ---------------------------------------------------------------------------------------------
// SENTRA REALTIME SERVICE
//
// Existing:
// - Report notifications
// - Staff task assignment alerts
// - Task escalation
// - SOS alerts and reminders
//
// SOS workflow:
// - Student receives their own SOS updates.
// - Assigned staff receives only their assigned SOS updates.
// - Admins receive all active SOS updates.
// - Every workflow notification is saved before being emitted.
// ---------------------------------------------------------------------------------------------

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

const ADMIN_ROOM = 'role:admin';
const userRoom = (id) => `user:${String(id)}`;

const positive = (name, dflt) => {
  const n = Number(process.env[name]);
  return n > 0 ? n : dflt;
};

const ESCALATE_MIN = Math.max(1, Number(process.env.ALERT_ESCALATE_MIN) || 5);
const SWEEP_SEC = Math.max(5, Number(process.env.ALERT_SWEEP_SEC) || 30);

const SOS_REMIND_UNSEEN_MIN = positive('SOS_REMIND_UNSEEN_MIN', 1);
const SOS_WARN_UNSEEN_MIN = positive('SOS_WARN_UNSEEN_MIN', 3);
const SOS_NOACTION_MIN = positive('SOS_NOACTION_MIN', 5);
const SOS_OPEN_REMIND_MIN = positive('SOS_OPEN_REMIND_MIN', 10);
const SOS_STAFF_ACCEPT_MIN = positive('SOS_STAFF_ACCEPT_MIN', 2);

// Urgent admin alerts use type `sos_reminder` with this category. The ordinary reminders never close them.
const URGENT = 'SOS-URGENT';
const NOT_ACCEPTED_TITLE = 'URGENT: staff has not accepted';
const WORKFLOW_TYPES = [
  'sos_alert', 'sos_reminder', 'sos_seen', 'sos_assigned', 'sos_staff_accepted', 'sos_help_approaching',
  'sos_staff_arrived', 'sos_arrival_response', 'sos_cancellation_requested', 'sos_cancellation_reviewed',
  'sos_problem_solved', 'sos_priority_updated',
];

let io = null;

// ---------------------------------------------------------------------------------------------
// SOCKET INITIALIZATION
// ---------------------------------------------------------------------------------------------

function init(httpServer) {
  const origins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim());

  io = new Server(httpServer, {
    cors: { origin: origins },
    maxHttpBufferSize: 10 * 1024,
  });

  // Only active, authenticated users can connect.
  io.use(async (socket, next) => {
    try {
      const token =
        typeof socket.handshake.auth?.token === 'string'
          ? socket.handshake.auth.token
          : '';

      if (!token) return next(new Error('unauthorized'));

      let payload;

      try {
        payload = jwt.verify(token, process.env.JWT_SECRET, {
          algorithms: ['HS256'],
        });
      } catch {
        return next(new Error('unauthorized'));
      }

      const user = await User.findById(payload.sub);

      if (!user || !user.isActive) {
        return next(new Error('unauthorized'));
      }

      socket.data.user = {
        id: String(user._id),
        role: user.role,
        name: user.name,
      };

      socket.data.exp = payload.exp;

      next();
    } catch (err) {
      console.error('Socket auth error:', err.message);
      next(new Error('server error'));
    }
  });

  io.on('connection', async (socket) => {
    const user = socket.data.user;

    socket.join(userRoom(user.id));

    if (user.role === 'admin') {
      socket.join(ADMIN_ROOM);
    }

    // Disconnect the socket when its login token expires.
    if (socket.data.exp) {
      const ms = Math.max(
        0,
        Math.min(socket.data.exp * 1000 - Date.now(), 2 ** 31 - 1)
      );

      const timer = setTimeout(() => {
        socket.emit('auth:expired');
        socket.disconnect(true);
      }, ms);

      timer.unref();

      socket.on('disconnect', () => clearTimeout(timer));
    }

    socket.on('alert:ack', async (payload, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};

      try {
        const id =
          payload && typeof payload === 'object'
            ? payload.id
            : undefined;

        reply(await acknowledge(user, id));
      } catch (err) {
        console.error('Ack failed:', err.message);

        reply({
          ok: false,
          message: 'Could not accept the alert. Please try again.',
        });
      }
    });

    // Restore notifications after reconnect.
    try {
      const pending = await Notification.pendingFor(user.id);

      socket.emit(
        'alerts:pending',
        pending.map((n) => n.toClient())
      );
    } catch (err) {
      console.error('Could not load pending alerts:', err.message);
    }

    // Restore SOS cases according to the user's role.
    try {
      if (user.role === 'admin') {
        const open = await SosAlert.listOpen(50)
          .populate('student', 'name phone rollNo department year')
          .populate('assignment.staff', 'name phone');

        socket.emit(
          'sos:active',
          open.map((s) => s.toAdmin())
        );
      }

      if (user.role === 'staff') {
        const assigned = await SosAlert.listOpenForStaff(user.id)
          .populate('student', 'name phone rollNo department year')
          .populate('assignment.staff', 'name phone');

        socket.emit(
          'sos:active',
          assigned.map((s) => s.toStaff())
        );
      }

      if (user.role === 'student') {
        const ownCases = await SosAlert.find({
          student: user.id,
          status: { $in: SosAlert.OPEN_STATUSES },
        })
          .sort({ createdAt: -1 })
          .limit(20)
          .populate('assignment.staff', 'name phone');

        socket.emit(
          'sos:active',
          ownCases.map((s) => s.toStudent())
        );
      }
    } catch (err) {
      console.error('Could not restore SOS cases:', err.message);
    }
  });

  return io;
}

// ---------------------------------------------------------------------------------------------
// GENERAL SOCKET HELPERS
// ---------------------------------------------------------------------------------------------

async function emitToUser(userId, event, data) {
  if (!io || !userId) return 0;

  const room = userRoom(userId);
  const sockets = await io.in(room).fetchSockets();

  io.to(room).emit(event, data);

  return sockets.length;
}

function emitToAdmins(event, data) {
  if (io) {
    io.to(ADMIN_ROOM).emit(event, data);
  }
}

async function isOnline(userId) {
  if (!io || !userId) return false;

  return (await io.in(userRoom(userId)).fetchSockets()).length > 0;
}

async function onlineAdminCount() {
  if (!io) return 0;

  return (await io.in(ADMIN_ROOM).fetchSockets()).length;
}

// ---------------------------------------------------------------------------------------------
// NOTIFICATION HELPERS
// ---------------------------------------------------------------------------------------------

async function saveAndSendNotification({
  recipient,
  type,
  referenceId,
  eventKey = null,
  title,
  message,
  from = '',
  category = 'SOS',
  status = '',
}) {
  if (!recipient || !referenceId) return null;

  const notification = await Notification.create({
    recipient,
    type,
    referenceId,
    eventKey,
    title,
    message: String(message || '').slice(0, 300),
    from: String(from || '').slice(0, 80),
    category,
    status,
  });

  await emitToUser(recipient, 'alert:new', notification.toClient());

  return notification;
}

async function activeAdmins() {
  return User.find({
    role: 'admin',
    isActive: true,
  }).select('name');
}

function getId(value) {
  if (!value) return null;
  return String(value._id || value.id || value);
}

// ---------------------------------------------------------------------------------------------
// REPORT TASK ACKNOWLEDGEMENT
// ---------------------------------------------------------------------------------------------

async function markAccepted(n, actorName) {
  await emitToUser(n.recipient, 'alert:cleared', {
    id: String(n._id),
  });

  if (n.type === 'task_assigned') {
    emitToAdmins('alert:acked', {
      id: String(n._id),
      ref: n.referenceId,
      by: actorName,
      at: n.ackAt,
    });

    await clearEscalations(n.referenceId);
  } else if (n.type === 'sos_alert') {
    await onSosAccepted(n);
  }
}

async function acknowledge(user, alertId) {
  if (
    typeof alertId !== 'string' ||
    !OBJECT_ID_RE.test(alertId)
  ) {
    return {
      ok: false,
      message: 'Alert not found.',
    };
  }

  const n = await Notification.findOneAndUpdate(
    {
      _id: alertId,
      recipient: user.id,
      ackAt: null,
    },
    {
      $set: { ackAt: new Date() },
    },
    { new: true }
  );

  if (n) {
    await markAccepted(n, user.name);

    return {
      ok: true,
      ref: n.referenceId,
    };
  }

  const exists = await Notification.exists({
    _id: alertId,
    recipient: user.id,
  });

  return exists
    ? { ok: true, already: true }
    : { ok: false, message: 'Alert not found.' };
}

// ---------------------------------------------------------------------------------------------
// REPORT TASK ALERTS
// ---------------------------------------------------------------------------------------------

async function clearTaskAlerts(userId, referenceId, actorName) {
  const pending = await Notification.find({
    recipient: userId,
    referenceId,
    type: 'task_assigned',
    ackAt: null,
  });

  let cleared = 0;

  for (const p of pending) {
    const n = await Notification.findOneAndUpdate(
      {
        _id: p._id,
        ackAt: null,
      },
      {
        $set: { ackAt: new Date() },
      },
      { new: true }
    );

    if (n) {
      await markAccepted(n, actorName);
      cleared += 1;
    }
  }

  return cleared;
}

async function clearEscalations(referenceId) {
  const warnings = await Notification.find({
    type: 'task_escalated',
    referenceId,
    ackAt: null,
  });

  for (const w of warnings) {
    const n = await Notification.findOneAndUpdate(
      {
        _id: w._id,
        ackAt: null,
      },
      {
        $set: { ackAt: new Date() },
      },
      { new: true }
    );

    if (n) {
      await emitToUser(n.recipient, 'alert:cleared', {
        id: String(n._id),
      });
    }
  }
}

async function alertTaskAssigned({ staff, incident, admin }) {
  const notification = await Notification.create({
    recipient: staff._id,
    type: 'task_assigned',
    referenceId: incident.referenceId,
    title: incident.title,
    category: incident.category,
    message: `New task assigned: ${incident.title}`,
    from: admin.name,
  });

  const delivered = await emitToUser(
    staff._id,
    'alert:new',
    notification.toClient()
  );

  return {
    notification,
    delivered,
  };
}

const STUDENT_ALERTS = {
  report_received: (i) =>
    `Your report ${i.referenceId} was received.`,

  report_status: (i) =>
    i.status === 'Resolved'
      ? `Your report ${i.referenceId} has been resolved. Open it to read the outcome.`
      : `Your report ${i.referenceId} is now ${i.status}.`,
};

async function notifyReporter({ incident, type }) {
  const text = STUDENT_ALERTS[type];

  if (!text) {
    throw new Error(`Unknown student alert type: ${type}`);
  }

  const reporterId =
    incident.reporter && incident.reporter._id
      ? incident.reporter._id
      : incident.reporter;

  const reporter = reporterId
    ? await User.findById(reporterId).select('role isActive')
    : null;

  if (
    !reporter ||
    !reporter.isActive ||
    reporter.role !== 'student'
  ) {
    return {
      sent: false,
      delivered: 0,
    };
  }

  const notification = await Notification.create({
    recipient: reporter._id,
    type,
    referenceId: incident.referenceId,
    title: incident.title,
    category: incident.category,
    message: text(incident),
    status: type === 'report_status' ? incident.status : '',
  });

  const delivered = await emitToUser(
    reporter._id,
    'alert:new',
    notification.toClient()
  );

  return {
    sent: true,
    delivered,
    notification,
  };
}

async function retractTaskAlerts(userId, referenceId) {
  const pending = await Notification.find({
    recipient: userId,
    referenceId,
    ackAt: null,
  });

  if (pending.length) {
    await Notification.deleteMany({
      _id: { $in: pending.map((n) => n._id) },
    });

    for (const n of pending) {
      await emitToUser(userId, 'alert:cleared', {
        id: String(n._id),
      });
    }
  }

  await clearEscalations(referenceId);
}

// ---------------------------------------------------------------------------------------------
// SOS WORKFLOW NOTIFICATION DEFINITIONS
//
// These notifications are generated from the SOS timeline.
// Generic events such as GPS updates, calls and reminders do not create
// additional workflow notifications.
// ---------------------------------------------------------------------------------------------

const SOS_EVENT_NOTIFICATIONS = {
  seen: {
    type: 'sos_seen',
    title: 'Your SOS has been seen',
    message: (sos) =>
      `The campus team has seen your emergency ${sos.referenceId}.`,
    recipients: ['student'],
  },

  staff_assigned: {
    type: 'sos_assigned',
    title: 'Staff member assigned',
    message: (sos) =>
      `A staff member has been assigned to emergency ${sos.referenceId}.`,
    recipients: ['student', 'staff', 'admins'],
  },

  staff_reassigned: {
    type: 'sos_assigned',
    title: 'Staff member reassigned',
    message: (sos) =>
      `A new staff member has been assigned to emergency ${sos.referenceId}.`,
    recipients: ['student', 'staff', 'admins'],
  },

  staff_acknowledged: {
    type: 'sos_staff_accepted',
    title: 'Staff accepted the emergency',
    message: (sos) =>
      `The assigned staff member accepted emergency ${sos.referenceId}.`,
    recipients: ['student', 'admins'],
  },

  help_approaching: {
    type: 'sos_help_approaching',
    title: 'Help is approaching',
    message: (sos) =>
      `The assigned staff member is on the way for emergency ${sos.referenceId}.`,
    recipients: ['student', 'admins'],
  },

  staff_nearby: {
    type: 'sos_help_approaching',
    title: 'Staff is near the student',
    message: (sos) =>
      `GPS shows the assigned staff member is close by for emergency ${sos.referenceId}. Arrival is not confirmed yet.`,
    recipients: ['student', 'admins'],
  },

  staff_arrived: {
    type: 'sos_staff_arrived',
    title: 'Staff reported arrival',
    message: (sos) =>
      `The assigned staff member reported arrival for ${sos.referenceId}. Please confirm arrival.`,
    recipients: ['student', 'admins'],
  },

  arrival_confirmed: {
    type: 'sos_arrival_response',
    title: 'Student confirmed staff arrival',
    message: (sos) =>
      `The student confirmed staff arrival for ${sos.referenceId}.`,
    recipients: ['staff', 'admins'],
  },

  arrival_disputed: {
    type: 'sos_arrival_response',
    title: 'Student has not received staff',
    message: (sos) =>
      `The student reported that staff has not arrived for ${sos.referenceId}. Follow up immediately.`,
    recipients: ['staff', 'admins'],
  },

  cancellation_requested: {
    type: 'sos_cancellation_requested',
    title: 'SOS cancellation requested',
    message: (sos) =>
      `The student requested cancellation of ${sos.referenceId}. Admin review is required.`,
    recipients: ['staff', 'admins'],
  },

  cancellation_approved: {
    type: 'sos_cancellation_reviewed',
    title: 'SOS cancellation approved',
    message: (sos) =>
      `The cancellation request for ${sos.referenceId} was approved.`,
    recipients: ['student', 'staff', 'admins'],
  },

  cancellation_rejected: {
    type: 'sos_cancellation_reviewed',
    title: 'SOS cancellation rejected',
    message: (sos) =>
      `The cancellation request for ${sos.referenceId} was rejected. The emergency remains active.`,
    recipients: ['student', 'staff', 'admins'],
  },

  problem_solved_submitted: {
    type: 'sos_problem_solved',
    title: 'Student submitted an update',
    message: (sos) =>
      `The student submitted a problem-solved update for ${sos.referenceId}. Admin review is required.`,
    recipients: ['staff', 'admins'],
  },

  priority_set: {
    type: 'sos_priority_updated',
    title: 'Emergency priority updated',
    message: (sos) =>
      `Emergency ${sos.referenceId} priority is now ${sos.priority || 'updated'}.`,
    recipients: ['student', 'staff', 'admins'],
  },

  resolved: {
    type: 'sos_resolved',
    title: 'Emergency resolved',
    message: (sos) =>
      `Emergency ${sos.referenceId} has been marked as resolved by the admin.`,
    recipients: ['student', 'staff', 'admins'],
  },

  closed_unconfirmed: {
    type: 'sos_resolved',
    title: 'Emergency case closed',
    message: (sos) =>
      `Emergency ${sos.referenceId} was closed without student confirmation. Please review the case details.`,
    recipients: ['student', 'staff', 'admins'],
  },
};

// The title of the urgent admin alert for this event, or '' when the event is not urgent.
function urgentTitle(sos, eventType) {
  if (eventType === 'arrival_disputed') return 'URGENT: staff has not arrived';

  if (eventType === 'problem_solved_submitted') {
    const responses = sos.problemSolvedResponses || [];
    const last = responses[responses.length - 1];

    if (last && (last.outcome !== 'fully_solved' || last.furtherAssistance)) {
      return 'URGENT: student still needs help';
    }
  }

  return '';
}

// Sends one notification for a timeline event to its correct recipients.
// The event timestamp is used to prevent duplicate notifications if the same
// SOS update is published more than once.
async function notifySosTimelineEvent(sos) {
  const events = sos.events || [];
  const event = events[events.length - 1];

  if (!event || !event.type || !event.at) return;

  const config = SOS_EVENT_NOTIFICATIONS[event.type];

  if (!config) return;

  const studentId = getId(sos.student);
  const staffId = getId(sos.assignment?.staff);

  const recipients = [];

  if (config.recipients.includes('student') && studentId) {
    recipients.push(studentId);
  }

  if (config.recipients.includes('staff') && staffId) {
    recipients.push(staffId);
  }

  if (config.recipients.includes('admins')) {
    const admins = await activeAdmins();

    for (const admin of admins) {
      recipients.push(String(admin._id));
    }
  }

  const uniqueRecipients = [...new Set(recipients)];

  const urgent = urgentTitle(sos, event.type);

  // Timeline event schema uses _id: false, so create a deterministic key
  // from the event's type, timestamp and actor.
  const eventTime = new Date(event.at).getTime();

  if (!Number.isFinite(eventTime)) return;

  const eventKey = [
    event.type,
    eventTime,
    getId(event.actor) || 'system',
  ].join(':');

  for (const recipient of uniqueRecipients) {
    const isAdmin = recipient !== studentId && recipient !== staffId;
    const alarm = isAdmin && urgent;
    const type = alarm ? 'sos_reminder' : config.type;

    const isStudent = recipient === studentId;

    try {
      await saveAndSendNotification({
        recipient,
        type,
        referenceId: sos.referenceId,
        eventKey,
        title: alarm ? urgent : config.title,
        message: config.message(sos),

        // Never reveal admin/staff identity to the student.
        from: isStudent ? '' : event.actorName || '',

        category: alarm ? URGENT : 'SOS',
        status: sos.status,
      });
    } catch (err) {
      // MongoDB unique index prevents duplicate event notifications.
      // E11000 means this event was already saved for this recipient.
      if (err.code === 11000) {
        continue;
      }

      console.error(
        `SOS workflow notification failed (${config.type}):`,
        err.message
      );
    }
  }
}

// ---------------------------------------------------------------------------------------------
// SOS RESPONSE SHAPES AND REALTIME FAN-OUT
// ---------------------------------------------------------------------------------------------

async function loadPopulatedSos(sos) {
  if (!sos || !sos._id) return sos;

  return (
    (await SosAlert.findById(sos._id)
      .populate('student', 'name phone rollNo department year')
      .populate('assignment.staff', 'name phone')) || sos
  );
}

// Publishes one SOS to the student, its assigned staff member and all admins.
// Each role receives its own restricted response shape.
async function publishSos(sos) {
  if (!sos) return;

  const full = await loadPopulatedSos(sos);

  // Notification failure must not block live SOS updates.
  try {
    await notifySosTimelineEvent(full);
  } catch (err) {
    console.error(
      'SOS workflow notification processing failed:',
      err.message
    );
  }

  const studentId = getId(full.student);
  const staffId = getId(full.assignment?.staff);

  if (studentId) {
    try {
      await emitToUser(
        studentId,
        'sos:update',
        full.toStudent()
      );
    } catch (err) {
      console.error('Student SOS update failed:', err.message);
    }
  }

  if (staffId) {
    try {
      await emitToUser(
        staffId,
        'sos:update',
        full.toStaff()
      );
    } catch (err) {
      console.error('Staff SOS update failed:', err.message);
    }
  }

  try {
    emitToAdmins('sos:update', full.toAdmin());
  } catch (err) {
    console.error('Admin SOS update failed:', err.message);
  }
}

// ---------------------------------------------------------------------------------------------
// SOS: NEW ALERT
// ---------------------------------------------------------------------------------------------

async function alertSos({ sos, student }) {
  const admins = await User.find({
    role: 'admin',
    isActive: true,
  });

  const where = sos.place
    ? ` Place: ${sos.place}.`
    : '';

  const shared = sos.location
    ? ' Location shared.'
    : '';

  const message =
    `${student.name} pressed "Alert campus team".${where}${shared}`.slice(0, 300);

  let notified = 0;
  let delivered = 0;

  for (const admin of admins) {
    try {
      const n = await Notification.create({
        recipient: admin._id,
        type: 'sos_alert',
        referenceId: sos.referenceId,
        title: 'SOS alert from a student',
        message,
        from: student.name,
        category: 'SOS',
        status: sos.status,
      });

      notified += 1;

      delivered += await emitToUser(
        admin._id,
        'alert:new',
        n.toClient()
      );
    } catch (err) {
      console.error(
        'SOS alert failed for one admin:',
        err.message
      );
    }
  }

  try {
    sos.deliveredTo = delivered;
    await sos.save();
  } catch (err) {
    console.error('Could not store deliveredTo:', err.message);
  }

  // Send the initial SOS state to all relevant connected users.
  await publishSos(sos);

  return {
    admins: admins.length,
    notified,
    delivered,
  };
}

// ---------------------------------------------------------------------------------------------
// CLOSE PENDING SOS ALERTS
// ---------------------------------------------------------------------------------------------

async function closeSosAlerts(
  referenceId,
  types = [
    'sos_alert',
    'sos_reminder',
    'sos_assigned',
    'sos_staff_accepted',
    'sos_help_approaching',
    'sos_staff_arrived',
    'sos_arrival_response',
    'sos_cancellation_requested',
    'sos_cancellation_reviewed',
    'sos_problem_solved',
    'sos_priority_updated',
    'sos_resolved',
  ],
  extra = {}
) {
  if (!referenceId) return;

  const pending = await Notification.find({
    type: { $in: types },
    referenceId,
    ackAt: null,
    ...extra,
  });

  for (const p of pending) {
    try {
      const n = await Notification.findOneAndUpdate(
        {
          _id: p._id,
          ackAt: null,
        },
        {
          $set: { ackAt: new Date() },
        },
        { new: true }
      );

      if (n) {
        await emitToUser(n.recipient, 'alert:cleared', {
          id: String(n._id),
        });
      }
    } catch (err) {
      console.error(
        'Could not clear SOS notification:',
        err.message
      );
    }
  }
}

// Removes alerts that the assignment has made untrue:
//  - "staff has not accepted", once that person accepted or somebody else was assigned;
//  - the assignment alert of an earlier staff member.
async function clearOutdatedStaffAlerts(sos) {
  const assignment = sos.assignment;
  if (!assignment || !assignment.staff) return;

  const filter = { title: NOT_ACCEPTED_TITLE };
  if (assignment.stage === 'assigned') {
    filter.createdAt = { $lt: assignment.assignedAt };
  }
  await closeSosAlerts(sos.referenceId, ['sos_reminder'], filter);

  if (!(sos.events || []).some((event) => event.type === 'staff_reassigned')) return;

  const old = await Notification.find({
    referenceId: sos.referenceId,
    type: 'sos_assigned',
    ackAt: null,
    recipient: { $ne: getId(assignment.staff) },
  });

  for (const n of old) {
    const person = await User.findById(n.recipient).select('role');

    if (person && person.role === 'staff') {
      await closeSosAlerts(sos.referenceId, ['sos_assigned'], { recipient: n.recipient });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// ADMIN ACCEPTS SOS
// ---------------------------------------------------------------------------------------------

async function onSosAccepted(n) {
  const sos = await SosAlert.findOne({
    referenceId: n.referenceId,
  });

  if (!sos) return;

  const admin = await User.findById(n.recipient).select('name');

  const won = await SosAlert.acknowledge(
    sos._id,
    n.recipient,
    n.ackAt || new Date(),
    admin ? admin.name : ''
  );

  if (!won) return;

  await closeSosAlerts(won.referenceId);

  await publishSos(won);
}

// ---------------------------------------------------------------------------------------------
// SOS CLOSED / CANCELLED / UPDATED
// ---------------------------------------------------------------------------------------------

async function sosClosed(sos) {
  if (!sos) return;

  // A finished case leaves no waiting alerts behind. The closing notification is created after this,
  // so it still reaches everybody. An accepted case only stops the buzzer.
  if (SosAlert.OPEN_STATUSES.includes(sos.status)) {
    await closeSosAlerts(sos.referenceId);
  } else {
    await closeSosAlerts(sos.referenceId, WORKFLOW_TYPES);
  }

  await publishSos(sos);
}

const sosCancelled = sosClosed;

async function sosStudentOkay(result) {
  if (!result || !result.alert) return;

  if (result.outcome === 'cancelled') {
    await sosClosed(result.alert);
  } else if (result.outcome === 'safe') {
    await publishSos(result.alert);
  }
}

const sosUpdated = publishSos;

// ---------------------------------------------------------------------------------------------
// TASK ESCALATION SWEEP
// ---------------------------------------------------------------------------------------------

async function runEscalationSweep(now = new Date()) {
  const cutoff = new Date(
    now.getTime() - ESCALATE_MIN * 60 * 1000
  );

  const due = await Notification.dueForEscalation(cutoff);

  let escalated = 0;

  for (const d of due) {
    const claimed = await Notification.findOneAndUpdate(
      {
        _id: d._id,
        ackAt: null,
        escalatedAt: null,
      },
      {
        $set: { escalatedAt: now },
      },
      { new: true }
    );

    if (!claimed) continue;

    const staff = await User.findById(claimed.recipient);
    const staffName = staff
      ? staff.name
      : 'The assigned staff member';

    const admins = await activeAdmins();

    for (const admin of admins) {
      const warning = await Notification.create({
        recipient: admin._id,
        type: 'task_escalated',
        referenceId: claimed.referenceId,
        title: claimed.title,
        category: claimed.category,
        message:
          `${staffName} has not accepted ${claimed.referenceId} for ${ESCALATE_MIN} min.`,
        from: staffName,
      });

      await emitToUser(
        admin._id,
        'alert:new',
        warning.toClient()
      );
    }

    escalated += 1;
  }

  return escalated;
}

// ---------------------------------------------------------------------------------------------
// SOS REMINDER SWEEP
// ---------------------------------------------------------------------------------------------

const msOf = (minutes) => minutes * 60 * 1000;

const timeOf = (value) => {
  const t = new Date(value).getTime();
  return Number.isFinite(t) ? t : 0;
};

function lastSosActivity(sos) {
  let t = timeOf(sos.ackAt || sos.createdAt);

  for (const event of sos.events || []) {
    t = Math.max(t, timeOf(event.at));
  }

  if (sos.lastReminderAt) {
    t = Math.max(t, timeOf(sos.lastReminderAt));
  }

  return t;
}

function reminderDue(sos, now = new Date()) {
  const nowMs = now.getTime();
  const count = sos.reminderCount || 0;

  if (sos.status === 'sent') {
    const age = nowMs - timeOf(sos.createdAt);

    if (count === 0) {
      return age >= msOf(SOS_REMIND_UNSEEN_MIN);
    }

    if (count === 1) {
      return age >= msOf(SOS_WARN_UNSEEN_MIN);
    }

    return (
      nowMs -
      timeOf(sos.lastReminderAt || sos.createdAt)
    ) >= msOf(SOS_WARN_UNSEEN_MIN);
  }

  if (sos.status === 'acknowledged') {
    const called = (sos.events || []).some((event) =>
      ['call_student', 'call_security', 'call_staff', 'call_admin'].includes(event.type)
    );

    return (
      nowMs - lastSosActivity(sos)
    ) >= msOf(
      called
        ? SOS_OPEN_REMIND_MIN
        : SOS_NOACTION_MIN
    );
  }

  return false;
}

function reminderText(sos, studentName, now = new Date()) {
  const who = studentName || 'A student';

  const mins = Math.max(
    1,
    Math.round(
      (now.getTime() - timeOf(sos.createdAt)) / 60000
    )
  );

  const ref = sos.referenceId;

  if (sos.status === 'sent') {
    return (sos.reminderCount || 0) === 0
      ? {
          title: 'SOS is still waiting',
          message: `${who}'s SOS ${ref} is still waiting for an admin. Open it now.`,
        }
      : {
          title: 'SOS: nobody has seen it',
          message: `${who}'s SOS ${ref} has been open for ${mins} min and no admin has seen it.`,
        };
  }

  if (sos.studentSafeAt) {
    return {
      title: 'SOS can be closed',
      message: `${who} confirmed they are okay. Open ${ref} to resolve it.`,
    };
  }

  return {
    title: 'SOS is still open',
    message: `${who}'s SOS ${ref} is still open after ${mins} min. Update the case or close it.`,
  };
}

async function sendSosReminder(sos, now) {
  await closeSosAlerts(
    sos.referenceId,
    ['sos_reminder'],
    { category: { $ne: URGENT } }
  );

  let recipients = [];

  if (
    sos.status === 'acknowledged' &&
    sos.ackBy
  ) {
    const owner = await User.findOne({
      _id: sos.ackBy,
      role: 'admin',
      isActive: true,
    });

    if (owner) recipients = [owner];
  }

  if (!recipients.length) {
    recipients = await activeAdmins();
  }

  const student = await User.findById(sos.student).select('name');

  const content = reminderText(
    sos,
    student ? student.name : '',
    now
  );

  let sent = 0;

  for (const admin of recipients) {
    try {
      const n = await Notification.create({
        recipient: admin._id,
        type: 'sos_reminder',
        referenceId: sos.referenceId,
        title: content.title,
        message: content.message.slice(0, 300),
        from: student ? student.name : '',
        category: 'SOS',
        status: sos.status,
      });

      await emitToUser(
        admin._id,
        'alert:new',
        n.toClient()
      );

      sent += 1;
    } catch (err) {
      console.error(
        'SOS reminder failed for one admin:',
        err.message
      );
    }
  }

  return sent;
}

const SOS_EMAIL_AFTER_MS = 2 * 60 * 1000;
const SOS_EMAIL_MAX_AGE_MS = 60 * 60 * 1000; // never email about old test cases left as "sent"

async function emailPendingSos(now = new Date()) {
  try {
    const pending = await SosAlert.find({
      status: 'sent',
      adminEmailSentAt: null,
      createdAt: { $lte: new Date(now - SOS_EMAIL_AFTER_MS), $gte: new Date(now - SOS_EMAIL_MAX_AGE_MS) },
    }).select('_id createdAt');
    if (!pending.length) return;

    const admins = await User.find({ role: 'admin', isActive: true }).select('email');
    const to = admins.map((a) => a.email).filter(Boolean);
    if (!to.length) return;

    for (const sos of pending) {
      // Claim first, so one SOS is never emailed twice.
      const claim = await SosAlert.updateOne(
        { _id: sos._id, status: 'sent', adminEmailSentAt: null },
        { $set: { adminEmailSentAt: now } }
      );
      if (!claim.modifiedCount) continue;

      // Not awaited, so a slow mail server cannot delay the sweep. A failed send is retried.
      sendMail({ to, ...templates.sosPending(sos) })
        .then((ok) => ok || SosAlert.updateOne({ _id: sos._id }, { $set: { adminEmailSentAt: null } }))
        .catch((e) => console.error('SOS email retry reset failed:', e.message));
    }
  } catch (e) {
    console.error('SOS email check failed:', e.message);
  }
}


async function runSosReminderSweep(now = new Date()) {
        await emailPendingSos(now);  
  const open = await SosAlert.listOpen(100);

  let reminded = 0;

  for (const sos of open) {
    if (!reminderDue(sos, now)) continue;

    const claimed = await SosAlert.claimReminder(
      sos._id,
      sos.reminderCount || 0,
      now
    );

    if (!claimed) continue;

    try {
      await sendSosReminder(claimed, now);

      await publishSos(claimed);

      reminded += 1;
    } catch (err) {
      console.error('SOS reminder failed:', err.message);
    }
  }

  return reminded;
}

// ---------------------------------------------------------------------------------------------
// STAFF ACCEPT TIMEOUT
// Admins are warned once per assignment. Nobody is reassigned automatically.
// ---------------------------------------------------------------------------------------------

async function runStaffTimeoutSweep(now = new Date()) {
  const open = await SosAlert.listOpen(100);
  let warned = 0;

  for (const sos of open) {
    const assignment = sos.assignment;

    if (!assignment || assignment.stage !== 'assigned' || sos.studentSafeAt) continue;
    if (now.getTime() - timeOf(assignment.assignedAt) < msOf(SOS_STAFF_ACCEPT_MIN)) continue;

    const already = await Notification.exists({
      type: 'sos_reminder',
      referenceId: sos.referenceId,
      title: NOT_ACCEPTED_TITLE,
      createdAt: { $gte: assignment.assignedAt },
    });
    if (already) continue;

    for (const admin of await activeAdmins()) {
      try {
        await saveAndSendNotification({
          recipient: admin._id,
          type: 'sos_reminder',
          referenceId: sos.referenceId,
          title: NOT_ACCEPTED_TITLE,
          message:
            `${assignment.staffName || 'The assigned staff member'} has not accepted ${sos.referenceId} ` +
            `for ${SOS_STAFF_ACCEPT_MIN} min. Call them or assign someone else.`,
          from: assignment.staffName,
          category: URGENT,
          status: sos.status,
        });
      } catch (err) {
        console.error('Staff timeout alert failed:', err.message);
      }
    }
    warned += 1;
  }

  return warned;
}

// ---------------------------------------------------------------------------------------------
// START / STOP BACKGROUND SWEEPS
// ---------------------------------------------------------------------------------------------

let sweepTimer = null;
let sweeping = false;

function startEscalation() {
  if (sweepTimer) return;

  sweepTimer = setInterval(async () => {
    if (sweeping) return;

    sweeping = true;

    try {
      await runEscalationSweep();
    } catch (err) {
      console.error('Escalation sweep failed:', err.message);
    }

    try {
      await runStaffTimeoutSweep();
    } catch (err) {
      console.error('Staff timeout sweep failed:', err.message);
    }

    try {
      await runSosReminderSweep();
      
    } catch (err) {
      console.error('SOS reminder sweep failed:', err.message);
    } finally {
      sweeping = false;
    }
  }, SWEEP_SEC * 1000);

  sweepTimer.unref();

  console.log(
    `Escalation on: unaccepted task alerts are escalated to admins after ${ESCALATE_MIN} min.`
  );

  console.log(
    `SOS reminders on: unseen ${SOS_REMIND_UNSEEN_MIN}/${SOS_WARN_UNSEEN_MIN} min, ` +
    `seen without action ${SOS_NOACTION_MIN} min, ` +
    `open ${SOS_OPEN_REMIND_MIN} min (checked every ${SWEEP_SEC} s).`
  );
}

function stopEscalation() {
  if (sweepTimer) {
    clearInterval(sweepTimer);
  }

  sweepTimer = null;
}

// ---------------------------------------------------------------------------------------------
// EXPORTS
// ---------------------------------------------------------------------------------------------

// A new follow-up message. The reporter's message goes to the assigned staff member (or to every admin when nobody
// is assigned); a team message goes to the reporter. No names and no message text, so anonymity is not affected.
async function notifyMessage({ incident, from }) {
  let recipients = [incident.reporter];
  if (from === 'reporter') {
    recipients = incident.assignedTo
      ? [incident.assignedTo]
      : (await User.find({ role: 'admin', isActive: true }).select('_id')).map((u) => u._id);
  }
  await Promise.all(recipients.map((recipient) => saveAndSendNotification({
    recipient,
    type: 'report_message',
    referenceId: incident.referenceId,
    title: 'New message',
    message: `New message on report ${incident.referenceId}.`,
    category: 'Report',
  })));
}

// The reporter said a resolved report is not actually resolved: tell every admin.
async function notifyReopenRequest(incident) {
  const admins = await User.find({ role: 'admin', isActive: true }).select('_id');
  await Promise.all(admins.map((admin) => saveAndSendNotification({
    recipient: admin._id,
    type: 'report_feedback',
    referenceId: incident.referenceId,
    title: 'Reopen requested',
    message: `Report ${incident.referenceId} was marked not resolved by the reporter.`,
    category: 'Report',
  })));
}

// A new chat message. Live event 'chat:message' carries only { referenceId, thread, from } (screens then reload),
// and a bell notification goes to the other people in that chat. internal thread: NEVER the reporter.
async function notifyChat({ incident, from, thread }) {
  const internal = thread === 'internal';
  const idOf = (v) => (v ? String(v._id || v) : null);
  const staff = idOf(incident.assignedTo);
  const reporter = idOf(incident.reporter);
  const admins = (await User.find({ role: 'admin', isActive: true }).select('_id')).map((u) => String(u._id));

  const people = new Set(admins);
  if (staff) people.add(staff);
  if (!internal && reporter) people.add(reporter);
  if (internal) people.delete(reporter);

  // The sender also gets the live event (their other tabs), but no bell notification.
  const sender = from === 'reporter' ? [reporter] : from === 'staff' ? [staff] : [];
  const event = { referenceId: incident.referenceId, thread, from };

  await Promise.all([...people].map(async (id) => {
    await emitToUser(id, 'chat:message', event);
    // An admin's message does not ring the other admins' bells.
    if (sender.includes(id) || (from === 'admin' && admins.includes(id))) return;
    await saveAndSendNotification({
      recipient: id,
      type: 'report_message',
      referenceId: incident.referenceId,
      title: internal ? 'New internal message' : 'New message',
      message: `New ${internal ? 'internal ' : ''}message on report ${incident.referenceId}.`,
      category: 'Report',
    });
  }));
}

module.exports = {
  notifyChat,
  init,
  notifyReopenRequest,
  notifyMessage,

  emitToUser,
  emitToAdmins,
  isOnline,
  acknowledge,

  alertTaskAssigned,
  retractTaskAlerts,
  clearTaskAlerts,
  notifyReporter,

  onlineAdminCount,

  alertSos,
  sosCancelled,
  sosClosed,
  sosStudentOkay,
  sosUpdated,

  runEscalationSweep,
  runSosReminderSweep,
  runStaffTimeoutSweep,
  reminderDue,
  reminderText,

  startEscalation,
  stopEscalation,
};
