const ServiceRequestService = require('../services/service-request.service');
const WorkOrderService = require('../services/work-order.service');
const User = require('../models/User.model');
const ApiError = require('../utils/ApiError');
const { ROLES, SERVICE_REQUEST_STATUS } = require('../config/constants');
const { sendSuccess } = require('../utils/response');

class AgencyController {
  static async getQueue(req, res) {
    const filters = { ...req.query, excludePendingApproval: true };
    const result = await ServiceRequestService.list(filters, req.query);
    return sendSuccess(res, result.items, 200, { pagination: result.pagination });
  }

  static async getRequestDetails(req, res) {
    const item = await ServiceRequestService.getById(req.params.id);
    if (item.status === SERVICE_REQUEST_STATUS.PENDING_APPROVAL) {
      throw ApiError.forbidden('Common area service request is awaiting RWA approval.');
    }
    return sendSuccess(res, item, 200);
  }

  static async dispatch(req, res) {
    const result = await WorkOrderService.dispatch(req.params.id, req.body, req.user);
    return sendSuccess(res, result, 201);
  }

  static async listTechnicians(req, res) {
    const technicians = await User.find({ role: ROLES.TECHNICIAN, active: true })
      .select('userId name phone role skills propertyId')
      .lean();
    return sendSuccess(res, technicians, 200);
  }
}

module.exports = AgencyController;

