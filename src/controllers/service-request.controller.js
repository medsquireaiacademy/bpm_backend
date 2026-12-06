const ServiceRequestService = require('../services/service-request.service');
const { ROLES } = require('../config/constants');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/response');

class ServiceRequestController {
  static async list(req, res) {
    const filters = { ...req.query };
    if (req.user?.role === ROLES.RESIDENT) {
      filters.householdId = req.user.householdId || '__NONE__';
    }
    const result = await ServiceRequestService.list(filters, req.query);
    return sendSuccess(res, result.items, 200, { pagination: result.pagination });
  }

  static async getById(req, res) {
    const item = await ServiceRequestService.getById(req.params.id);
    if (req.user?.role === ROLES.RESIDENT) {
      const sameHousehold = req.user.householdId && item.property?.householdId === req.user.householdId;
      const sameUser = item.requester?.userId === req.user.userId;
      if (!sameHousehold && !sameUser) {
        throw ApiError.forbidden('You are not authorized to access another household service request.');
      }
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
    const item = await ServiceRequestService.close(req.params.id, req.user);
    return sendSuccess(res, item, 200);
  }
}

module.exports = ServiceRequestController;

