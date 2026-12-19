const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Notification = require('../models/Notification');

// ---------------------------------------------------------------------------------------------
// Real-time alerts ("buzzer").
//
//  server -> browser                          browser -> server
//  alerts:pending  [alert, ...]  on connect   alert:ack  { id }  (callback: { ok, already?, message? })
//  alert:new       alert         live buzzer
//  alert:cleared   { id }        accepted (also on the person's other tabs/devices)
//  alert:acked     { id, ref, by, at }   admins only: a staff member accepted a task
//                  (also sent when the staff member starts working on it without pressing Accept)
//  alert:new with type "task_escalated"  admins only: a staff member did not accept in time
//  auth:expired                  the login token ran out; the socket closes right after
//
// Every alert is saved in MongoDB BEFORE it is sent, so nothing is lost if the person is offline.
// ---------------------------------------------------------------------------------------------

const OBJECT_ID_RE = /^[a-f\d]{24}$/i;
const ADMIN_ROOM = 'role:admin';
const userRoom = (id) => `user:${id}`;

// Escalation: if a staff member has not accepted a task alert within ESCALATE_MIN minutes, every admin is warned (once).
const ESCALATE_MIN = Math.max(1, Number(process.env.ALERT_ESCALATE_MIN) || 5);
const SWEEP_SEC = Math.max(5, Number(process.env.ALERT_SWEEP_SEC) || 30);

let io = null;

function init(httpServer) {
  const origins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map((s) => s.trim());
  io = new Server(httpServer, { cors: { origin: origins }, maxHttpBufferSize: 10 * 1024 });

  // Only a signed-in, active user may connect. The token comes from socket.io's `auth` option.
  io.use(async (socket, next) => {
    try {
      const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
      if (!token) return next(new Error('unauthorized'));
      let payload;
      try {
        payload = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
      } catch {
        return next(new Error('unauthorized'));
      }
      const user = await User.findById(payload.sub);
      if (!user || !user.isActive) return next(new Error('unauthorized'));
      socket.data.user = { id: String(user._id), role: user.role, name: user.name };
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
    if (user.role === 'admin') socket.join(ADMIN_ROOM);

    // A socket outlives the HTTP request that created it, so close it when the login token expires.
    if (socket.data.exp) {
      const ms = Math.max(0, Math.min(socket.data.exp * 1000 - Date.now(), 2 ** 31 - 1));
      const timer = setTimeout(() => { socket.emit('auth:expired'); socket.disconnect(true); }, ms);
      timer.unref();
      socket.on('disconnect', () => clearTimeout(timer));
    }

    // Alerts that arrived while the person was offline (or not yet accepted).
    try {
      const pending = await Notification.pendingFor(user.id);
      socket.emit('alerts:pending', pending.map((n) => n.toClient()));
    } catch (err) {
      console.error('Could not load pending alerts:', err.message);
    }

    socket.on('alert:ack', async (payload, cb) => {
      const reply = typeof cb === 'function' ? cb : () => {};
      try {
        const id = payload && typeof payload === 'object' ? payload.id : undefined;
        reply(await acknowledge(user, id));
      } catch (err) {
        console.error('Ack failed:', err.message);
        reply({ ok: false, message: 'Could not accept the alert. Please try again.' });
      }
    });
  });

  return io;
}

// Sends an event to every open tab/device of one user. Returns how many sockets received it.
async function emitToUser(userId, event, data) {
  if (!io) return 0;
  const room = userRoom(userId);
  const sockets = await io.in(room).fetchSockets();
  io.to(room).emit(event, data);
  return sockets.length;
}

function emitToAdmins(event, data) {
  if (io) io.to(ADMIN_ROOM).emit(event, data);
}

async function isOnline(userId) {
  if (!io) return false;
  return (await io.in(userRoom(userId)).fetchSockets()).length > 0;
}

// Marks one alert as accepted and tells everybody who needs to know.
//  - task_assigned: stops the buzzer on all of the staff member's tabs, tells the admins, and removes the
//    admins' "not accepted in time" warnings for the same report.
//  - task_escalated (an admin pressing Accept on a warning): only that admin's tabs are cleared.
async function markAccepted(n, actorName) {
  await emitToUser(n.recipient, 'alert:cleared', { id: String(n._id) });
  if (n.type === 'task_assigned') {
    emitToAdmins('alert:acked', { id: String(n._id), ref: n.referenceId, by: actorName, at: n.ackAt });
    await clearEscalations(n.referenceId);
  }
}

// The staff member presses "Accept". Used by the socket event AND by the REST fallback route.
// Only the alert's own recipient can accept it; anything else looks like "not found".
async function acknowledge(user, alertId) {
  if (typeof alertId !== 'string' || !OBJECT_ID_RE.test(alertId)) return { ok: false, message: 'Alert not found.' };

  const n = await Notification.findOneAndUpdate(
    { _id: alertId, recipient: user.id, ackAt: null },
    { $set: { ackAt: new Date() } },
    { new: true }
  );
  if (n) {
    await markAccepted(n, user.name);
    return { ok: true, ref: n.referenceId };
  }
  const exists = await Notification.exists({ _id: alertId, recipient: user.id });
  return exists ? { ok: true, already: true } : { ok: false, message: 'Alert not found.' };
}

// The staff member started working on the report (changed its status) without pressing "Accept".
// That counts as accepting: the pending alert is closed, otherwise the admins would get a wrong escalation.
async function clearTaskAlerts(userId, referenceId, actorName) {
  const pending = await Notification.find({ recipient: userId, referenceId, type: 'task_assigned', ackAt: null });
  let cleared = 0;
  for (const p of pending) {
    const n = await Notification.findOneAndUpdate({ _id: p._id, ackAt: null }, { $set: { ackAt: new Date() } }, { new: true });
    if (n) { await markAccepted(n, actorName); cleared += 1; }
  }
  return cleared;
}

// Removes the admins' un-accepted "not accepted in time" warnings for one report.
async function clearEscalations(referenceId) {
  const warnings = await Notification.find({ type: 'task_escalated', referenceId, ackAt: null });
  for (const w of warnings) {
    const n = await Notification.findOneAndUpdate({ _id: w._id, ackAt: null }, { $set: { ackAt: new Date() } }, { new: true });
    if (n) await emitToUser(n.recipient, 'alert:cleared', { id: String(n._id) });
  }
}

// Called when the admin assigns a report: save the alert, then buzz the staff member.
// `delivered` = how many of their tabs/devices are open right now (0 means they will see it on next sign-in).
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
  const delivered = await emitToUser(staff._id, 'alert:new', notification.toClient());
  return { notification, delivered };
}

// The report was given to someone else: remove this person's un-accepted alerts for it and stop their buzzer.
// The admins' warning about the previous person is no longer true either, so it goes too.
async function retractTaskAlerts(userId, referenceId) {
  const pending = await Notification.find({ recipient: userId, referenceId, ackAt: null });
  if (pending.length) {
    await Notification.deleteMany({ _id: { $in: pending.map((n) => n._id) } });
    for (const n of pending) await emitToUser(userId, 'alert:cleared', { id: String(n._id) });
  }
  await clearEscalations(referenceId);
}

// ---------------------------------------------------------------------------------------------
// Escalation sweep. Every SWEEP_SEC seconds: alerts older than ESCALATE_MIN minutes that nobody accepted
// are escalated ONCE. Each admin gets a saved "task_escalated" alert (so offline admins see it on sign-in)
// and a live buzzer if they are online.
// ---------------------------------------------------------------------------------------------
async function runEscalationSweep(now = new Date()) {
  const cutoff = new Date(now.getTime() - ESCALATE_MIN * 60 * 1000);
  const due = await Notification.dueForEscalation(cutoff);
  let escalated = 0;
  for (const d of due) {
    // Claim it first. If two sweeps overlap, only one of them gets the claim, so admins are never warned twice.
    const claimed = await Notification.findOneAndUpdate(
      { _id: d._id, ackAt: null, escalatedAt: null },
      { $set: { escalatedAt: now } },
      { new: true }
    );
    if (!claimed) continue;

    const staff = await User.findById(claimed.recipient);
    const staffName = staff ? staff.name : 'The assigned staff member';
    const admins = await User.find({ role: 'admin', isActive: true });
    for (const a of admins) {
      const warning = await Notification.create({
        recipient: a._id,
        type: 'task_escalated',
        referenceId: claimed.referenceId,
        title: claimed.title,
        category: claimed.category,
        message: `${staffName} has not accepted ${claimed.referenceId} for ${ESCALATE_MIN} min.`,
        from: staffName,
      });
      await emitToUser(a._id, 'alert:new', warning.toClient());
    }
    escalated += 1;
  }
  return escalated;
}

let sweepTimer = null;
let sweeping = false;
function startEscalation() {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    if (sweeping) return; // the previous sweep is still running
    sweeping = true;
    try { await runEscalationSweep(); }
    catch (err) { console.error('Escalation sweep failed:', err.message); }
    finally { sweeping = false; }
  }, SWEEP_SEC * 1000);
  sweepTimer.unref();
  console.log(`Escalation on: unaccepted task alerts are escalated to admins after ${ESCALATE_MIN} min.`);
}
function stopEscalation() {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

module.exports = {
  init, emitToUser, emitToAdmins, isOnline, acknowledge,
  alertTaskAssigned, retractTaskAlerts, clearTaskAlerts,
  runEscalationSweep, startEscalation, stopEscalation,
};