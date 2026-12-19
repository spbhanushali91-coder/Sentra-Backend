module.exports = {
  ROLES: ['student', 'staff', 'admin'],
  SELF_SIGNUP_ROLES: ['student', 'staff'], // admin self-register nahi karega
  ASSIGNABLE_ROLES: ['staff'], // admin sirf staff ko task assign kar sakta hai
  CATEGORIES: ['Harassment', 'Bullying', 'Theft', 'Safety hazard', 'Cyber incident', 'Other'],
  STATUSES: ['Pending', 'In Review', 'Resolved'],
  STAFF_SETTABLE_STATUSES: ['In Review', 'Resolved'], // assigned staff wapas "Pending" nahi kar sakta
  REFERENCE_PREFIX: 'SEN',
};