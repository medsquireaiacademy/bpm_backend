const ApiError = require('../utils/ApiError');
const { ROLES, normalizeRole } = require('../config/constants');

const authorize = (...allowedRoles) => (req, res, next) => {
  if (!req.user) {
    return next(ApiError.unauthorized('Authentication required', 'UNAUTHENTICATED'));
  }

  const userRole = normalizeRole(req.user.role || req.user.rawRole);

  // System clients and Super Admins can bypass role restrictions across portals
  if (userRole === ROLES.SYSTEM_CLIENT || userRole === ROLES.SUPER_ADMIN) {
    return next();
  }

  const normalizedAllowed = allowedRoles.map((r) => normalizeRole(r));
  if (normalizedAllowed.length && !normalizedAllowed.includes(userRole)) {
    return next(
      ApiError.forbidden(
        `User role '${req.user.rawRole || req.user.role}' is not authorized to access this resource`,
        'FORBIDDEN'
      )
    );
  }

  next();
};

module.exports = authorize;

