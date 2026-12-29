const express = require('express');
const SosAlert = require('../models/SosAlert');
const User = require('../models/User');

const { requireAuth, requireRole } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');

const {
  alertSos,
  sosClosed,
  sosUpdated,
  isOnline,
  emitToUser,
} = require('../services/realtime');
const { buildSosPdf } = require('../services/sosPdf');

// ---------------------------------------------------------------------------------------------
// SENTRA EMERGENCY / SOS ROUTES
//
// STUDENT
// POST   /api/sos
// GET    /api/sos/latest
// GET    /api/sos/open
// POST   /api/sos/:id/cancel
// POST   /api/sos/:id/problem-solved
// POST   /api/sos/:id/arrival
// POST   /api/sos/:id/gps
//
// STUDENT + ADMIN
// POST   /api/sos/:id/log-call
//
// STUDENT + STAFF + ADMIN
// GET    /api/sos/:id/contacts
//
// STUDENT (own case) + ASSIGNED STAFF + ADMIN, closed cases only
// GET    /api/sos/:id/summary.pdf
//
// ADMIN
// GET    /api/sos
// GET    /api/sos/:id
// POST   /api/sos/:id/seen
// POST   /api/sos/:id/priority
// POST   /api/sos/:id/assign
// POST   /api/sos/:id/cancellation-review
// POST   /api/sos/:id/resolve
// POST   /api/sos/:id/close-unconfirmed
// GET    /api/sos/staff/available
//
// STAFF
// GET    /api/sos/assigned
// POST   /api/sos/assigned/:id/step
// POST   /api/sos/assigned/:id/log-call
// POST   /api/sos/assigned/:id/gps
//
// ---------------------------------------------------------------------------------------------

const router = express.Router();

router.use(requireAuth);

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;

const PRIORITIES = ['Critical', 'High', 'Moderate'];

// Who may log a call to whom.
const CALL_TARGETS = {
  admin: {
    student: 'call_student',
    security: 'call_security',
    staff: 'call_staff',
  },
  staff: {
    student: 'call_student',
    admin: 'call_admin',
  },
  student: {
    staff: 'call_staff',
    admin: 'call_admin',
  },
};

const CLOSED_STATUSES = ['resolved', 'closed_unconfirmed', 'cancelled'];

const RETRY_WINDOW_MS = 60 * 1000;

const REQUEST_ID_RE = /^[\w-]{8,64}$/;

const text = (value) =>
  typeof value === 'string' ? value.trim() : '';

const num = (value) =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : null;

const bodyOf = (req) =>
  req.body && typeof req.body === 'object'
    ? req.body
    : {};

const actor = (req) => ({
  id: req.user._id,
  name: req.user.name,
});

const admin = [requireRole('admin')];
const student = [requireRole('student')];
const staff = [requireRole('staff')];

const isOpen = (sos) =>
  SosAlert.OPEN_STATUSES.includes(sos.status);

const notFound = (res) =>
  res.status(404).json({
    success: false,
    message: 'Emergency case not found.',
  });

const conflict = (res, message) =>
  res.status(409).json({
    success: false,
    message,
  });

const badRequest = (res, message) =>
  res.status(400).json({
    success: false,
    message,
  });

// Emergency submission rate limit.
const sendLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 6,
  key: (req) => `sos:${String(req.user._id)}`,
});

// GPS rate limit.
const gpsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  key: (req) => `sos-gps:${String(req.user._id)}`,
});

// ---------------------------------------------------------------------------------------------
// REALTIME HELPERS
// ---------------------------------------------------------------------------------------------

async function push(fn, value) {
  try {
    await fn(value);
  } catch (err) {
    console.error('SOS realtime update failed:', err.message);
  }
}

async function populateAdmin(sos) {
  await sos.populate([
    {
      path: 'student',
      select: 'name phone rollNo department year',
    },
    {
      path: 'assignment.staff',
      select: 'name phone department designation',
    },
    {
      path: 'ackBy',
      select: 'name',
    },
    {
      path: 'closedBy',
      select: 'name',
    },
    {
      path: 'prioritySetBy',
      select: 'name',
    },
    {
      path: 'cancellation.reviewedBy',
      select: 'name',
    },
  ]);

  return sos;
}

async function sendAdmin(res, sos, extra = {}) {
  await populateAdmin(sos);

  return res.json({
    success: true,
    ...extra,
    alert: sos.toAdmin(),
  });
}

async function populateStaff(sos) {
  await sos.populate([
    {
      path: 'student',
      select: 'name phone rollNo department year',
    },
    {
      path: 'assignment.staff',
      select: 'name phone department designation',
    },
  ]);

  return sos;
}

async function sendStaff(res, sos, extra = {}) {
  await populateStaff(sos);

  return res.json({
    success: true,
    ...extra,
    alert: sos.toStaff(),
  });
}

// The student view needs the assigned staff member's phone number.
async function studentView(sos) {
  await sos.populate('assignment.staff', 'name phone');
  return sos.toStudent();
}

// True when the student's LATEST response says the problem is over and no more help is needed.
function confirmsSafe(sos) {
  const responses = sos.problemSolvedResponses || [];
  const last = responses[responses.length - 1];

  return !!last &&
    last.outcome === 'fully_solved' &&
    last.furtherAssistance === false;
}

// Copies that answer into studentSafeAt.
async function syncStudentSafe(sos) {
  if (sos.status !== 'acknowledged') return sos;

  if (confirmsSafe(sos)) {
    if (sos.studentSafeAt) return sos;

    const result = await SosAlert.studentOkay(
      sos._id,
      sos.student._id || sos.student
    );

    if (!result) return sos;

    await push(sosUpdated, result.alert);

    return result.alert;
  }

  // The student now says they still need help: take the confirmation back.
  if (sos.studentSafeAt && (sos.problemSolvedResponses || []).length) {
    const updated = await SosAlert.findOneAndUpdate(
      { _id: sos._id, status: 'acknowledged' },
      { $set: { studentSafeAt: null } },
      { new: true }
    );

    if (!updated) return sos;

    await push(sosUpdated, updated);

    return updated;
  }

  return sos;
}

// ---------------------------------------------------------------------------------------------
// REPEATED REQUEST
// ---------------------------------------------------------------------------------------------

async function sendExisting(res, found) {
  let sos = found;

  if (isOpen(sos)) {
    const repeated = await SosAlert.markRepeat(sos._id, sos.student);

    if (repeated) {
      sos = repeated;
      await push(sosUpdated, repeated);
    }
  }

  return res.json({
    success: true,
    message: 'This emergency alert was already received.',
    already: true,
    alert: await studentView(sos),
  });
}

// ---------------------------------------------------------------------------------------------
// LOAD SOS CASE
// ---------------------------------------------------------------------------------------------

async function loadAlert(req, res, next) {
  try {
    if (!OBJECT_ID_RE.test(req.params.id)) {
      return notFound(res);
    }

    const sos = await SosAlert.findById(req.params.id);

    if (!sos) {
      return notFound(res);
    }

    req.sos = sos;

    next();
  } catch (err) {
    next(err);
  }
}

// Use after loadAlert.
// Admin: any case. Student: own case. Staff: the case assigned to them.
function ownAlert(req, res, next) {
  const { role, _id } = req.user;

  const same = (value) =>
    !!value &&
    String(value._id || value) === String(_id);

  const allowed =
    role === 'admin' ||
    (role === 'student' && same(req.sos.student)) ||
    (role === 'staff' && same(req.sos.assignment?.staff));

  return allowed ? next() : notFound(res);
}

// ---------------------------------------------------------------------------------------------
// LOCATION VALIDATION
// ---------------------------------------------------------------------------------------------

function cleanLocation(value) {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const lat = num(value.lat);
  const lng = num(value.lng);

  if (
    lat === null ||
    lng === null ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return undefined;
  }

  const accuracy = num(value.accuracy);

  return {
    lat,
    lng,
    accuracy:
      accuracy !== null &&
      accuracy >= 0 &&
      accuracy <= 100000
        ? accuracy
        : null,
  };
}

// ---------------------------------------------------------------------------------------------
// STAFF OWNERSHIP CHECK
// ---------------------------------------------------------------------------------------------

async function loadAssignedStaff(req, res, next) {
  try {
    if (!OBJECT_ID_RE.test(req.params.id)) {
      return notFound(res);
    }

    const sos = await SosAlert.findOne({
      _id: req.params.id,
      'assignment.staff': req.user._id,
      status: { $in: SosAlert.OPEN_STATUSES },
    });

    if (!sos) {
      return notFound(res);
    }

    req.sos = sos;

    next();
  } catch (err) {
    next(err);
  }
}

// =============================================================================================
// STUDENT ROUTES
// =============================================================================================

// ---------------------------------------------------------------------------------------------
// STUDENT: SEND SOS
// Required: description. Optional: place and location.
// ---------------------------------------------------------------------------------------------

router.post(
  '/',
  student,
  sendLimiter,
  async (req, res, next) => {
    try {
      const body = bodyOf(req);

      if (body.confirm !== true) {
        return badRequest(
          res,
          'Please confirm before sending the emergency alert.'
        );
      }

      const description = text(body.description);

      if (description.length < 5) {
        return badRequest(
          res,
          'Please describe the emergency in at least 5 characters.'
        );
      }

      if (description.length > 1500) {
        return badRequest(
          res,
          'Emergency description cannot exceed 1500 characters.'
        );
      }

      const place = text(body.place).slice(0, 200);

      const clientRequestId = REQUEST_ID_RE.test(
        text(body.clientRequestId)
      )
        ? text(body.clientRequestId)
        : undefined;

      const same = clientRequestId
        ? await SosAlert.findOne({
            student: req.user._id,
            clientRequestId,
          })
        : await SosAlert.findOne({
            student: req.user._id,
            status: { $in: SosAlert.OPEN_STATUSES },
            studentSafeAt: null,
            description,
            place,
            createdAt: {
              $gte: new Date(Date.now() - RETRY_WINDOW_MS),
            },
          }).sort({ createdAt: -1 });

      if (same) {
        return await sendExisting(res, same);
      }

      let sos;

      try {
        sos = await SosAlert.create({
          referenceId: await SosAlert.nextReferenceId(),
          student: req.user._id,
          clientRequestId,
          description,
          place,
          location: cleanLocation(body.location),
        });
      } catch (err) {
        if (err.code !== 11000 || !clientRequestId) {
          throw err;
        }

        const first = await SosAlert.findOne({
          student: req.user._id,
          clientRequestId,
        });

        if (!first) throw err;

        return await sendExisting(res, first);
      }

      // The emergency is saved before notifications are attempted.
      try {
        await alertSos({
          sos,
          student: req.user,
        });
      } catch (err) {
        console.error('SOS alert push failed:', err.message);
      }

      return res.status(201).json({
        success: true,
        message: 'Emergency alert saved successfully.',
        alert: sos.toStudent(),
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: RESTORE MOST RECENT OPEN SOS
// ---------------------------------------------------------------------------------------------

router.get(
  '/latest',
  student,
  async (req, res, next) => {
    try {
      const latest = await SosAlert.findOne({
        student: req.user._id,
        status: { $in: SosAlert.OPEN_STATUSES },
      }).sort({ createdAt: -1 });

      return res.json({
        success: true,
        alert: latest ? await studentView(latest) : null,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: RESTORE ALL OPEN SOS CASES
// ---------------------------------------------------------------------------------------------

router.get(
  '/open',
  student,
  async (req, res, next) => {
    try {
      const rows = await SosAlert.find({
        student: req.user._id,
        status: { $in: SosAlert.OPEN_STATUSES },
      })
        .sort({ createdAt: -1 })
        .limit(20);

      const alerts = [];

      for (const row of rows) {
        alerts.push(await studentView(row));
      }

      return res.json({ success: true, alerts });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: REQUEST CANCELLATION
// ---------------------------------------------------------------------------------------------

router.post(
  '/:id/cancel',
  student,
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      const reason = text(bodyOf(req).reason);

      if (reason.length < 3) {
        return badRequest(
          res,
          'Please provide a reason for requesting cancellation.'
        );
      }

      if (reason.length > 500) {
        return badRequest(
          res,
          'Cancellation reason cannot exceed 500 characters.'
        );
      }

      const updated = await SosAlert.requestCancellation(
        req.sos._id,
        req.user._id,
        reason
      );

      if (!updated) {
        return conflict(
          res,
          'A cancellation request is already pending or this case is closed.'
        );
      }

      await push(sosUpdated, updated);

      return res.json({
        success: true,
        message: 'Cancellation request sent to the Admin for review.',
        alert: await studentView(updated),
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: PROBLEM SOLVED / UPDATE RESPONSE
// ---------------------------------------------------------------------------------------------

router.post(
  '/:id/problem-solved',
  student,
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      const body = bodyOf(req);

      const response = {
        description: text(body.description),
        outcome: body.outcome,
        helpReceived: body.helpReceived,
        furtherAssistance: body.furtherAssistance,
      };

      if (response.description.length < 3) {
        return badRequest(
          res,
          'Please describe what happened.'
        );
      }

      if (response.description.length > 1500) {
        return badRequest(
          res,
          'Description cannot exceed 1500 characters.'
        );
      }

      if (
        !['fully_solved', 'partially_solved', 'not_solved']
          .includes(response.outcome)
      ) {
        return badRequest(
          res,
          'Choose a valid problem status.'
        );
      }

      if (
        typeof response.helpReceived !== 'boolean' ||
        typeof response.furtherAssistance !== 'boolean'
      ) {
        return badRequest(
          res,
          'Please answer both assistance questions.'
        );
      }

      const updated = await SosAlert.submitProblemSolved(
        req.sos._id,
        req.user._id,
        response
      );

      if (!updated) {
        return conflict(
          res,
          'Unable to save this response. Please refresh and try again.'
        );
      }

      await push(sosUpdated, updated);

      const current = await syncStudentSafe(updated);

      return res.json({
        success: true,
        message: 'Your response has been submitted to the campus team.',
        alert: await studentView(current),
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: CONFIRM OR DISPUTE STAFF ARRIVAL
// ---------------------------------------------------------------------------------------------

router.post(
  '/:id/arrival',
  student,
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      const arrived = bodyOf(req).arrived;

      if (typeof arrived !== 'boolean') {
        return badRequest(
          res,
          'Please confirm whether the staff member has arrived.'
        );
      }

      const updated = await SosAlert.answerArrival(
        req.sos._id,
        req.user._id,
        arrived
      );

      if (!updated) {
        return conflict(
          res,
          'Arrival cannot be updated at this stage.'
        );
      }

      await push(sosUpdated, updated);

      return res.json({
        success: true,
        message: arrived
          ? 'Staff arrival confirmed.'
          : 'Admin has been informed that staff has not arrived.',
        alert: await studentView(updated),
      });
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// STUDENT: GPS UPDATE
// ---------------------------------------------------------------------------------------------

router.post(
  '/:id/gps',
  student,
  gpsLimiter,
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      const location = cleanLocation(bodyOf(req).location);

      if (!location) {
        return badRequest(
          res,
          'Valid GPS coordinates are required.'
        );
      }

      const updated = await SosAlert.addGpsRecord(
        req.sos._id,
        req.user._id,
        'student',
        location
      );

      if (!updated) {
        return conflict(
          res,
          'GPS update is not available for this emergency.'
        );
      }

      await push(sosUpdated, updated);

      return res.json({
        success: true,
        message: 'Location updated.',
      });
    } catch (err) {
      next(err);
    }
  }
);

// =============================================================================================
// STAFF ROUTES
// =============================================================================================

// STAFF: LIST THEIR OPEN ASSIGNMENTS
router.get(
  '/assigned',
  staff,
  async (req, res, next) => {
    try {
      const rows = await SosAlert.listOpenForStaff(req.user._id);

      for (const row of rows) {
        await populateStaff(row);
      }

      return res.json({
        success: true,
        alerts: rows.map((row) => row.toStaff()),
      });
    } catch (err) {
      next(err);
    }
  }
);

// STAFF: ACCEPT / APPROACHING / ARRIVED
// step = accept | approaching | arrived
router.post(
  '/assigned/:id/step',
  staff,
  loadAssignedStaff,
  async (req, res, next) => {
    try {
      const step = text(bodyOf(req).step);

      if (!['accept', 'approaching', 'arrived'].includes(step)) {
        return badRequest(
          res,
          'Choose accept, approaching or arrived.'
        );
      }

      const updated = await SosAlert.staffStep(
        req.sos._id,
        actor(req),
        step
      );

      if (!updated) {
        return conflict(
          res,
          'This assignment has already changed or the action is not available.'
        );
      }

      await push(sosUpdated, updated);

      return sendStaff(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// STAFF: LOG CALL
// target = student | admin
router.post(
  '/assigned/:id/log-call',
  staff,
  loadAssignedStaff,
  async (req, res, next) => {
    try {
      const body = bodyOf(req);

      const type = Object.hasOwn(CALL_TARGETS.staff, body.target)
        ? CALL_TARGETS.staff[body.target]
        : null;

      if (!type) {
        return badRequest(
          res,
          'Staff can log a call to the student or Admin.'
        );
      }

      const updated = await SosAlert.logCall(
        req.sos._id,
        type,
        actor(req),
        text(body.note)
      );

      if (!updated) {
        return conflict(res, 'This emergency is no longer open.');
      }

      await push(sosUpdated, updated);

      return sendStaff(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// STAFF: GPS UPDATE
router.post(
  '/assigned/:id/gps',
  staff,
  gpsLimiter,
  loadAssignedStaff,
  async (req, res, next) => {
    try {
      const location = cleanLocation(bodyOf(req).location);

      if (!location) {
        return badRequest(
          res,
          'Valid GPS coordinates are required.'
        );
      }

      const updated = await SosAlert.addGpsRecord(
        req.sos._id,
        req.user._id,
        'staff',
        location
      );

      if (!updated) {
        return conflict(
          res,
          'GPS tracking is no longer available for this assignment.'
        );
      }

      await push(sosUpdated, updated);

      return res.json({
        success: true,
        message: 'Staff location updated.',
      });
    } catch (err) {
      next(err);
    }
  }
);

// =============================================================================================
// SHARED ROUTES
// =============================================================================================

// Student or admin records a call. Staff use /assigned/:id/log-call above.
router.post(
  '/:id/log-call',
  requireRole('admin', 'student'),
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const targets = CALL_TARGETS[req.user.role];

      const type = Object.hasOwn(targets, body.target)
        ? targets[body.target]
        : null;

      if (!type) {
        return badRequest(res, 'Choose who was called.');
      }

      const updated = await SosAlert.logCall(
        req.sos._id,
        type,
        actor(req),
        text(body.note)
      );

      if (!updated) {
        return conflict(res, 'This emergency is no longer open.');
      }

      await push(sosUpdated, updated);

      if (req.user.role === 'admin') {
        return await sendAdmin(res, updated);
      }

      return res.json({
        success: true,
        alert: await studentView(updated),
      });
    } catch (err) {
      next(err);
    }
  }
);

// Phone numbers for the call buttons. Each person gets the other two.
// A closed case gives none.
router.get(
  '/:id/contacts',
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      if (!isOpen(req.sos)) {
        return conflict(res, 'This emergency is closed.');
      }

      const card = async (id) => {
        if (!id) return null;

        const person = await User.findById(id).select('name phone');

        return person
          ? { name: person.name, phone: person.phone || '' }
          : null;
      };

      const {
        student: studentId,
        ackBy,
        assignment,
      } = req.sos;

      const role = req.user.role;
      const contacts = {};

      if (role !== 'student') {
        contacts.student = await card(studentId);
      }

      if (role !== 'staff') {
        contacts.staff = await card(assignment?.staff);
      }

      if (role !== 'admin') {
        const desk = await card(ackBy);

        // The student is never told the admin's name.
        contacts.admin =
          desk && role === 'student'
            ? { name: 'Admin desk', phone: desk.phone }
            : desk;
      }

      return res.json({
        success: true,
        contacts,
      });
    } catch (err) {
      next(err);
    }
  }
);

// =============================================================================================
// ADMIN ROUTES
// =============================================================================================

// ADMIN: LIST STAFF FOR ASSIGNMENT
// All active staff. Online first, then the one with the fewest open emergencies.
router.get(
  '/staff/available',
  admin,
  async (req, res, next) => {
    try {
      const rows = await User.find({
        role: 'staff',
        isActive: true,
        isApproved: { $ne: false },

      })
        .select(
          'name email phone department staffId designation availability'
        )
        .sort({ name: 1 })
        .limit(500)
        .lean();

      const open = await SosAlert.listOpen(100);
      const tasks = new Map();

      for (const sos of open) {
        const id = sos.assignment?.staff;

        if (id) {
          tasks.set(
            String(id),
            (tasks.get(String(id)) || 0) + 1
          );
        }
      }

      const list = [];

      for (const person of rows) {
        list.push({
          id: String(person._id),
          name: person.name,
          email: person.email,
          phone: person.phone || '',
          department: person.department || '',
          staffId: person.staffId || '',
          designation: person.designation || '',
          availability: person.availability || 'available',
          online: await isOnline(person._id),
          openEmergencies: tasks.get(String(person._id)) || 0,
        });
      }

      list.sort(
        (a, b) =>
          Number(b.online) - Number(a.online) ||
          a.openEmergencies - b.openEmergencies
      );

      return res.json({
        success: true,
        staff: list,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: LIST ALL OPEN SOS CASES
router.get(
  '/',
  admin,
  async (req, res, next) => {
    try {
      const rows = await SosAlert.listOpen(100);

      for (const row of rows) {
        await populateAdmin(row);
      }

      const closed = await SosAlert.find({
        status: { $in: CLOSED_STATUSES },
      })
        .sort({ closedAt: -1 })
        .limit(20);

      for (const row of closed) {
        await populateAdmin(row);
      }

      return res.json({
        success: true,
        alerts: rows.map((row) => row.toAdmin()),
        closed: closed.map((row) => row.toAdmin()),
      });
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: VIEW ONE SOS CASE
router.get(
  '/:id',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      return await sendAdmin(res, req.sos);
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: ACCEPT / MARK AS SEEN
router.post(
  '/:id/seen',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const updated = await SosAlert.acknowledge(
        req.sos._id,
        req.user._id,
        new Date(),
        req.user.name
      );

      if (updated) {
        await push(sosClosed, updated);

        // The student may have answered "solved" before any admin saw the case.
        return await sendAdmin(
          res,
          await syncStudentSafe(updated)
        );
      }

      const current = await SosAlert.findById(req.sos._id);

      if (current && current.status === 'acknowledged') {
        return await sendAdmin(res, current, {
          already: true,
        });
      }

      return conflict(
        res,
        'This emergency is no longer awaiting acknowledgement.'
      );
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: SET MANUAL PRIORITY
// priority = Critical | High | Moderate
router.post(
  '/:id/priority',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const priority = text(bodyOf(req).priority);

      if (!PRIORITIES.includes(priority)) {
        return badRequest(
          res,
          'Choose Critical, High or Moderate priority.'
        );
      }

      const updated = await SosAlert.setPriority(
        req.sos._id,
        actor(req),
        priority
      );

      if (!updated) {
        return conflict(
          res,
          'Priority cannot be changed because this case is closed.'
        );
      }

      await push(sosUpdated, updated);

      return sendAdmin(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: ASSIGN / REASSIGN STAFF
router.post(
  '/:id/assign',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const staffId = text(bodyOf(req).staffId);

      if (!OBJECT_ID_RE.test(staffId)) {
        return badRequest(
          res,
          'Select a valid staff member.'
        );
      }

      const staffMember = await User.findOne({
        _id: staffId,
        role: 'staff',
        isActive: true,
        isApproved: { $ne: false },
      }).select('name');

      if (!staffMember) {
        return badRequest(
          res,
          'The selected staff account is unavailable.'
        );
      }

      const previous = req.sos.assignment?.staff
        ? String(req.sos.assignment.staff)
        : null;

      const updated = await SosAlert.assignStaff(
        req.sos._id,
        {
          id: staffMember._id,
          name: staffMember.name,
        },
        actor(req)
      );

      if (!updated) {
        const current = await SosAlert.findById(req.sos._id);

        if (!current || !isOpen(current)) {
          return conflict(
            res,
            'This emergency is already closed.'
          );
        }

        if (current.status === 'sent') {
          return conflict(
            res,
            'Accept the emergency first.'
          );
        }

        if (current.studentSafeAt) {
          return conflict(
            res,
            'The student has already confirmed they are safe.'
          );
        }

        return conflict(
          res,
          'This staff member is already assigned.'
        );
      }

      await push(sosUpdated, updated);

      // Tell the earlier staff member that the case is no longer theirs.
      if (previous) {
        await push(
          () =>
            emitToUser(
              previous,
              'sos:removed',
              { id: String(updated._id) }
            )
        );
      }

      return sendAdmin(res, updated);
    } catch (err) {
      next(err);
    }
  }
);



// ADMIN: REVIEW STUDENT CANCELLATION REQUEST
//
// decision = approved | rejected
// note is optional when rejecting, but useful for the audit timeline.
router.post(
  '/:id/cancellation-review',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const body = bodyOf(req);
      const decision = text(body.decision);
      const note = text(body.note);

      if (!['approved', 'rejected'].includes(decision)) {
        return badRequest(
          res,
          'Choose approved or rejected.'
        );
      }

      if (note.length > 300) {
        return badRequest(
          res,
          'Decision note cannot exceed 300 characters.'
        );
      }

      const updated = await SosAlert.reviewCancellation(
        req.sos._id,
        actor(req),
        decision,
        note
      );

      if (!updated) {
        return conflict(
          res,
          'There is no pending cancellation request to review.'
        );
      }

      if (decision === 'approved') {
        await push(sosClosed, updated);
      } else {
        await push(sosUpdated, updated);
      }

      return sendAdmin(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: FINAL RESOLUTION
// The student's Problem Solved response does not automatically resolve the case.
router.post(
  '/:id/resolve',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const note = text(bodyOf(req).note);

      if (note.length > 300) {
        return badRequest(
          res,
          'Resolution note cannot exceed 300 characters.'
        );
      }

      const before = await SosAlert.findById(req.sos._id);

      if (
        before &&
        before.status === 'acknowledged' &&
        !before.studentSafeAt
      ) {
        return conflict(
          res,
          'The student has not confirmed they are safe. Use "Close without confirmation".'
        );
      }

      const updated = await SosAlert.resolve(
        req.sos._id,
        actor(req),
        note
      );

      if (!updated) {
        const current = await SosAlert.findById(req.sos._id);

        if (!current || !isOpen(current)) {
          return conflict(
            res,
            'This emergency is already closed.'
          );
        }

        if (current.status === 'sent') {
          return conflict(
            res,
            'Mark the emergency as seen before resolving it.'
          );
        }

        return conflict(
          res,
          'Unable to resolve this emergency.'
        );
      }

      await push(sosClosed, updated);

      return sendAdmin(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// ADMIN: CLOSE WITHOUT STUDENT CONFIRMATION
// A written note is mandatory.
router.post(
  '/:id/close-unconfirmed',
  admin,
  loadAlert,
  async (req, res, next) => {
    try {
      const note = text(bodyOf(req).note);

      if (!note) {
        return badRequest(
          res,
          'Write why this emergency is being closed without student confirmation.'
        );
      }

      if (note.length > 300) {
        return badRequest(
          res,
          'Closure note cannot exceed 300 characters.'
        );
      }

      const updated = await SosAlert.closeUnconfirmed(
        req.sos._id,
        actor(req),
        note
      );

      if (!updated) {
        const current = await SosAlert.findById(req.sos._id);

        if (!current || !isOpen(current)) {
          return conflict(
            res,
            'This emergency is already closed.'
          );
        }

        if (current.status === 'sent') {
          return conflict(
            res,
            'Accept the emergency first.'
          );
        }

        return conflict(
          res,
          'The student has confirmed they are safe. Use Resolve.'
        );
      }

      await push(sosClosed, updated);

      return sendAdmin(res, updated);
    } catch (err) {
      next(err);
    }
  }
);

// ---------------------------------------------------------------------------------------------
// EMERGENCY SUMMARY PDF
//
// Admin: any finalized case.
// Student: own finalized case.
// Staff: finalized case assigned to them.
//
// Staff and students receive the restricted student-facing PDF.
// Admin receives the admin copy.
// ---------------------------------------------------------------------------------------------

router.get(
  '/:id/summary.pdf',
  loadAlert,
  ownAlert,
  async (req, res, next) => {
    try {
      if (!CLOSED_STATUSES.includes(req.sos.status)) {
        return conflict(
          res,
          'The emergency summary is available after the case is finalized.'
        );
      }

      await req.sos.populate([
        {
          path: 'student',
          select: 'name phone rollNo department year',
        },
        {
          path: 'assignment.staff',
          select: 'name phone',
        },
      ]);

      const audience =
        req.user.role === 'admin' ? 'admin' : 'student';

      const pdf = await buildSosPdf(
        req.sos,
        audience
      );

      const safeReference = String(
        req.sos.referenceId || 'SENTRA-emergency'
      ).replace(/[^a-zA-Z0-9_-]/g, '-');

      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition':
          `attachment; filename="${safeReference}-summary.pdf"`,
        'Content-Length': String(pdf.length),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });

      return res.status(200).send(pdf);
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;