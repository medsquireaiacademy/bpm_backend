const ServiceRequestService = require('../services/service-request.service');
const AgencyRoutingBusinessService = require('../business-services/agency-routing.business-service');
const TenancyPrivacyBusinessService = require('../business-services/tenancy-privacy.business-service');
const { ROLES, SERVICE_REQUEST_STATUS, normalizeRole } = require('../config/constants');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/response');

const isCommonAreaRequest = (item) =>
  String(item?.property?.complaintScope || '').toLowerCase().includes('common');

function sanitizeCommonAreaForResident(item) {
  const obj = typeof item?.toObject === 'function' ? item.toObject() : { ...item };
  if (!isCommonAreaRequest(obj)) {
    return obj;
  }

  // While open/in-progress between RWA & Agency, resident only sees initial submission state (no intermediate RWA/Agent updates)
  if (obj.status !== SERVICE_REQUEST_STATUS.CLOSED) {
    return {
      ...obj,
      status: SERVICE_REQUEST_STATUS.PENDING,
      workOrderIds: [],
      approval: { required: true, status: 'PENDING' },
      history: Array.isArray(obj.history) && obj.history.length > 0 ? [obj.history[0]] : [],
      redactedUntilClosed: true
    };
  }

  // Once CLOSED, notify/show resident ONLY completion + Thank You message
  return {
    ...obj,
    status: SERVICE_REQUEST_STATUS.CLOSED,
    workOrderIds: [],
    history: Array.isArray(obj.history)
      ? obj.history.filter((h, idx) => idx === 0 || h.toStatus === SERVICE_REQUEST_STATUS.CLOSED)
      : [],
    thankYouMessage: `Thank you! Your common area request (${obj.publicId}) has been completed.`
  };
}

class ServiceRequestController {
  static async list(req, res) {
    const filters = { ...req.query };
    const role = normalizeRole(req.user?.role || req.user?.rawRole);
    if (role === ROLES.RESIDENT) {
      const privacy = await TenancyPrivacyBusinessService.resolveResidentPrivacy(req);
      if (privacy.restricted) {
        return sendSuccess(res, [], 200, { pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } });
      }
      filters.householdId = req.user.householdId || '__NONE__';
      filters.residentFlatNumber = req.user.flatNumber || '';
      filters.residentPropertyId = req.user.propertyId || '';
      filters.residentUserId = req.user.userId || req.user.id || '';
    } else if ([ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR].includes(role)) {
      filters.excludePendingApproval = true;
      if (!filters.agencyId) {
        const matchedAgency = await AgencyRoutingBusinessService.findAgencyForUser({
          email: req.user.email,
          phone: req.user.phone
        });
        if (matchedAgency) {
          filters.agencyId = String(matchedAgency.id);
          filters.agencyEmail = matchedAgency.email;
        }
      }
    }
    const result = await ServiceRequestService.list(filters, req.query);
    const items =
      role === ROLES.RESIDENT
        ? result.items.map(sanitizeCommonAreaForResident)
        : result.items;
    return sendSuccess(res, items, 200, {
      pagination: result.pagination,
      statusCounts: result.statusCounts
    });
  }

  static async create(req, res) {
    const item = await ServiceRequestService.createFromAgencyOrAdmin(req.body, req.user);
    return sendSuccess(res, item, 201);
  }

  static async update(req, res) {
    const item = await ServiceRequestService.update(req.params.id, req.body, req.user);
    return sendSuccess(res, item, 200);
  }

  static async updateStatus(req, res) {
    const item = await ServiceRequestService.updateStatus(req.params.id, req.body, req.user);
    return sendSuccess(res, item, 200);
  }

  static async remove(req, res) {
    const result = await ServiceRequestService.remove(req.params.id, req.user);
    return sendSuccess(res, result, 200);
  }

  static async getById(req, res) {
    const item = await ServiceRequestService.getById(req.params.id);
    const role = normalizeRole(req.user?.role || req.user?.rawRole);
    if (role === ROLES.RESIDENT) {
      await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
      const sameHousehold = req.user.householdId && item.property?.householdId === req.user.householdId;
      const sameUser = item.requester?.userId === req.user.userId;
      if (!sameHousehold && !sameUser) {
        throw ApiError.forbidden('You are not authorized to access another household service request.');
      }
      return sendSuccess(res, sanitizeCommonAreaForResident(item), 200);
    }
    if (
      [ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR].includes(role) &&
      [SERVICE_REQUEST_STATUS.PENDING_APPROVAL, SERVICE_REQUEST_STATUS.REJECTED].includes(item.status)
    ) {
      throw ApiError.forbidden('Common area service request has not been approved by RWA.');
    }
    return sendSuccess(res, item, 200);
  }

  static async approve(req, res) {
    const item = await ServiceRequestService.approve(req.params.id, req.body.reason, req.user);
    return sendSuccess(res, item, 200);
  }

  static async reject(req, res) {
    const item = await ServiceRequestService.reject(req.params.id, req.body.reason, req.user);
    return sendSuccess(res, item, 200);
  }

  static async hold(req, res) {
    const item = await ServiceRequestService.hold(req.params.id, req.body.reason, req.user);
    return sendSuccess(res, item, 200);
  }

  static async resume(req, res) {
    const item = await ServiceRequestService.resume(req.params.id, req.user);
    return sendSuccess(res, item, 200);
  }

  static async resolve(req, res) {
    const item = await ServiceRequestService.resolve(req.params.id, req.user);
    return sendSuccess(res, item, 200);
  }

  static async close(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const role = normalizeRole(req.user?.role || req.user?.rawRole);
    if (role === ROLES.RESIDENT) {
      const existing = await ServiceRequestService.getById(req.params.id);
      const sameHousehold = req.user.householdId && existing.property?.householdId === req.user.householdId;
      const sameUser = existing.requester?.userId === req.user.userId;
      const sameFlat = req.user.flatNumber && existing.property?.flatNumber && String(existing.property.flatNumber).trim() === String(req.user.flatNumber).trim();
      if (!sameHousehold && !sameUser && !sameFlat) {
        throw ApiError.forbidden('You are not authorized to close another household service request.');
      }
    }
    const item = await ServiceRequestService.close(req.params.id, req.user, req.body);
    return sendSuccess(res, item, 200);
  }

  static async reopen(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const role = normalizeRole(req.user?.role || req.user?.rawRole);
    if (role === ROLES.RESIDENT) {
      const existing = await ServiceRequestService.getById(req.params.id);
      const sameHousehold = req.user.householdId && existing.property?.householdId === req.user.householdId;
      const sameUser = existing.requester?.userId === req.user.userId;
      const sameFlat = req.user.flatNumber && existing.property?.flatNumber && String(existing.property.flatNumber).trim() === String(req.user.flatNumber).trim();
      if (!sameHousehold && !sameUser && !sameFlat) {
        throw ApiError.forbidden('You are not authorized to reopen another household service request.');
      }
    }
    const item = await ServiceRequestService.reopen(req.params.id, req.body?.reason || req.body?.note, req.user);
    return sendSuccess(res, item, 200);
  }
}

module.exports = ServiceRequestController;

