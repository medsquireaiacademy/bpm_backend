const ServiceRequestService = require('../services/service-request.service');
const WorkOrderService = require('../services/work-order.service');
const AgencyRoutingBusinessService = require('../business-services/agency-routing.business-service');
const ApiError = require('../utils/ApiError');
const { SERVICE_REQUEST_STATUS } = require('../config/constants');
const { sendSuccess } = require('../utils/response');

class AgencyController {
  static async getQueue(req, res) {
    const filters = { ...req.query, excludePendingApproval: true };
    if (!filters.agencyId && req.user) {
      const matchedAgency = await AgencyRoutingBusinessService.findAgencyForUser({
        email: req.user.email,
        phone: req.user.phone
      });
      if (matchedAgency) {
        filters.agencyId = String(matchedAgency.id);
        filters.agencyEmail = matchedAgency.email;
      }
    }
    const result = await ServiceRequestService.list(filters, req.query);
    return sendSuccess(res, result.items, 200, { pagination: result.pagination });
  }

  static async getRequestDetails(req, res) {
    const item = await ServiceRequestService.getById(req.params.id);
    if (item.status === SERVICE_REQUEST_STATUS.PENDING_APPROVAL) {
      throw ApiError.forbidden('Common area service request is awaiting RWA approval.');
    }
    if (item.status === SERVICE_REQUEST_STATUS.REJECTED) {
      throw ApiError.forbidden('Service request was rejected by RWA and is not dispatched to Agency.');
    }
    return sendSuccess(res, item, 200);
  }

  static async dispatch(req, res) {
    const result = await WorkOrderService.dispatch(req.params.id, req.body, req.user);
    return sendSuccess(res, result, 201);
  }

  static async listTechnicians(req, res) {
    const webApiBase = (process.env.WEB_API_BASE || 'http://bpm.runasp.net').replace(/\/+$/, '');
    try {
      const upstream = await fetch(`${webApiBase}/api/Agency`, {
        signal: AbortSignal.timeout(4000)
      });
      if (!upstream.ok) {
        return sendSuccess(res, [], 200);
      }
      const payload = await upstream.json();
      const agencies = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
      const technicians = agencies.flatMap((agency) =>
        Array.isArray(agency.personnel)
          ? agency.personnel.map((person) => ({
              userId: person.employeeId || person.id || `${agency.id}-${person.name}`,
              name: person.name,
              phone: person.phone || '',
              role: person.role || 'TECHNICIAN',
              skills: person.skills || [],
              agencyId: agency.id,
              agencyName: agency.name
            }))
          : []
      );
      return sendSuccess(res, technicians, 200);
    } catch {
      return sendSuccess(res, [], 200);
    }
  }
}

module.exports = AgencyController;

