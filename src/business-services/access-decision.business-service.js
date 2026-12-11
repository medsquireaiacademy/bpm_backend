const { ROLES, normalizeRole } = require('../config/constants');
const ApiError = require('../utils/ApiError');

class AccessDecisionBusinessService {
  /**
   * Asserts that a security guard cannot self-approve visitor access requests
   */
  static assertGuardCannotSelfApprove(user) {
    if (normalizeRole(user?.role) === ROLES.SECURITY_GUARD) {
      throw ApiError.forbidden('Security guards cannot approve visitor access requests. Resident or admin approval required.');
    }
  }

  /**
   * Validates resident permission to decide on an access request
   */
  static assertResidentDecisionAuthorization(accessRequest, user) {
    const role = normalizeRole(user?.role || user?.rawRole);
    if ([ROLES.SYSTEM_CLIENT, ROLES.SUPER_ADMIN, ROLES.SECURITY_ADMIN, ROLES.AGENCY_ADMIN].includes(role)) {
      return;
    }

    if (role === ROLES.RESIDENT) {
      if (
        accessRequest.propertyId &&
        user.propertyId &&
        String(accessRequest.propertyId) !== String(user.propertyId)
      ) {
        throw ApiError.forbidden('Residents can only approve or reject access requests for their own apartment property.');
      }

      const sameHousehold =
        accessRequest.householdId &&
        user.householdId &&
        String(accessRequest.householdId) === String(user.householdId);
      const sameFlat =
        accessRequest.flatNumber &&
        user.flatNumber &&
        String(accessRequest.flatNumber).trim().toLowerCase() === String(user.flatNumber).trim().toLowerCase();

      if (!sameHousehold && !sameFlat) {
        throw ApiError.forbidden('Residents can only approve or reject access requests for their own flat.');
      }
      return;
    }

    throw ApiError.forbidden('Only the resident of the destination flat or an authorized administrator can decide on this request.');
  }
}

module.exports = AccessDecisionBusinessService;

