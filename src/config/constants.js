// FR-06 smart urgency triage. Rule-based, not AI: "High" when the reporter said they are NOT safe OR the incident is
// still ongoing. Case and spaces do not matter. Everything else (also an unanswered question) is "Normal".
const said = (v, word) => typeof v === 'string' && v.trim().toLowerCase() === word;
const priorityOf = (isSafe, isOngoing) => (said(isSafe, 'no') || said(isOngoing, 'yes') ? 'High' : 'Normal');
module.exports = {
  ROLES: ['student', 'staff', 'admin'],
  SELF_SIGNUP_ROLES: ['student', 'staff'], // admin self-register nahi karega
  ASSIGNABLE_ROLES: ['staff'], // admin sirf staff ko task assign kar sakta hai
  CATEGORIES: ['Harassment', 'Bullying', 'Theft', 'Safety hazard', 'Cyber incident', 'Other'],
  STATUSES: ['Pending', 'In Review', 'Resolved'],
  STAFF_SETTABLE_STATUSES: ['In Review', 'Resolved'], // assigned staff wapas "Pending" nahi kar sakta
  REFERENCE_PREFIX: 'SEN',
  // Pending report itne ghante se zyada purani ho to SLA breach (admin ko laal warning).
  SLA_HOURS: 48,
  priorityOf,
};