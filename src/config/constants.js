const ROLES = {
  RESIDENT: 'RESIDENT',
  RWA_PRESIDENT: 'RWA_PRESIDENT',
  RWA_VICE_PRESIDENT: 'RWA_VICE_PRESIDENT',
  RWA_MANAGER: 'RWA_MANAGER',
  AGENCY_ADMIN: 'AGENCY_ADMIN',
  AGENCY_SUPERVISOR: 'AGENCY_SUPERVISOR',
  TECHNICIAN: 'TECHNICIAN',
  SECURITY_ADMIN: 'SECURITY_ADMIN',
  SECURITY_SUPERVISOR: 'SECURITY_SUPERVISOR',
  SECURITY_GUARD: 'SECURITY_GUARD',
  SYSTEM_CLIENT: 'SYSTEM_CLIENT',
  SUPER_ADMIN: 'SUPER_ADMIN'
};

function normalizeRole(rawRole = '') {
  const upper = String(rawRole || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (!upper) return '';
  if (upper === 'SYSTEM_CLIENT') return ROLES.SYSTEM_CLIENT;
  if (upper === 'SUPER ADMIN' || upper === 'SUPER_ADMIN' || upper === 'SUPERADMIN') return ROLES.SUPER_ADMIN;
  if (
    upper === 'AGENCY_ADMIN' ||
    upper === 'AGENCY ADMIN' ||
    upper === 'AGENCY_OWNER' ||
    upper === 'AGENCY OWNER' ||
    upper === 'AGENCY_MANAGER' ||
    upper === 'AGENCY MANAGER' ||
    upper === 'OWNER' ||
    upper === 'MANAGER' ||
    upper === 'ADMIN' ||
    upper === 'ADMINISTRATOR' ||
    upper.includes('AGENCY ADMIN') ||
    upper.includes('AGENCY OWNER') ||
    upper.includes('AGENCY MANAGER')
  ) {
    return ROLES.AGENCY_ADMIN;
  }
  if (upper === 'SECURITY_SUPERVISOR' || upper === 'SECURITY SUPERVISOR') {
    return ROLES.SECURITY_SUPERVISOR;
  }
  if (
    upper === 'AGENCY_SUPERVISOR' ||
    upper === 'AGENCY SUPERVISOR' ||
    upper === 'SUPERVISOR' ||
    upper.includes('AGENCY SUPERVISOR')
  ) {
    return ROLES.AGENCY_SUPERVISOR;
  }
  if (upper === 'RWA PRESIDENT' || upper === 'RWA_PRESIDENT' || upper === 'PRESIDENT') return ROLES.RWA_PRESIDENT;
  if (upper === 'RWA VICE PRESIDENT' || upper === 'RWA_VICE_PRESIDENT' || upper === 'VICE PRESIDENT' || upper === 'VICE_PRESIDENT') return ROLES.RWA_VICE_PRESIDENT;
  if (
    upper === 'RWA MANAGER' ||
    upper === 'RWA_MANAGER' ||
    upper === 'RWA' ||
    upper === 'GENERAL SECRETARY' ||
    upper === 'SECRETARY' ||
    upper === 'TREASURER' ||
    upper === 'JOINT SECRETARY' ||
    upper === 'JOINT TREASURER' ||
    upper.includes('COMMITTEE MEMBER')
  ) {
    return ROLES.RWA_MANAGER;
  }
  return upper.replace(/\s+/g, '_');
}

module.exports = {
  ROLES,
  normalizeRole,

  SERVICE_REQUEST_STATUS: {
    PENDING: 'PENDING',
    PENDING_APPROVAL: 'PENDING_APPROVAL',
    APPROVED: 'APPROVED',
    ASSIGNED: 'ASSIGNED',
    IN_PROGRESS: 'IN_PROGRESS',
    ON_HOLD: 'ON_HOLD',
    RESOLVED: 'RESOLVED',
    CLOSED: 'CLOSED',
    REJECTED: 'REJECTED',
    CANCELLED: 'CANCELLED'
  },

  WORK_ORDER_STATUS: {
    OPEN: 'OPEN',
    PARTIALLY_ASSIGNED: 'PARTIALLY_ASSIGNED',
    ASSIGNED: 'ASSIGNED',
    IN_PROGRESS: 'IN_PROGRESS',
    ON_HOLD: 'ON_HOLD',
    RESOLVED: 'RESOLVED',
    CLOSED: 'CLOSED',
    CANCELLED: 'CANCELLED'
  },

  ASSIGNMENT_STATUS: {
    ASSIGNED: 'ASSIGNED',
    IN_PROGRESS: 'IN_PROGRESS',
    ON_HOLD: 'ON_HOLD',
    COMPLETED: 'COMPLETED',
    CLOSED: 'CLOSED',
    CANCELLED: 'CANCELLED'
  },

  GATE_PASS_STATUS: {
    ACTIVE: 'ACTIVE',
    USED: 'USED',
    REVOKED: 'REVOKED',
    EXPIRED: 'EXPIRED'
  },

  GATE_PASS_REQUEST_STATUS: {
    PENDING_APPROVAL: 'PENDING_APPROVAL',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
    ISSUED: 'ISSUED',
    CANCELLED: 'CANCELLED',
    EXPIRED: 'EXPIRED'
  },

  GATE_ACCESS_EVENT: {
    VERIFY_ALLOWED: 'VERIFY_ALLOWED',
    VERIFY_DENIED: 'VERIFY_DENIED',
    CHECKED_IN: 'CHECKED_IN',
    CHECKED_OUT: 'CHECKED_OUT'
  },

  PRIORITY: {
    URGENT: 'URGENT',
    HIGH: 'HIGH',
    NORMAL: 'NORMAL',
    LOW: 'LOW'
  },

  SOURCES: {
    RESIDENCE: 'RESIDENCE',
    RWA: 'RWA',
    AGENCY: 'AGENCY',
    TECHNICIAN: 'TECHNICIAN',
    SECURITY: 'SECURITY',
    SYSTEM: 'SYSTEM'
  }
};

