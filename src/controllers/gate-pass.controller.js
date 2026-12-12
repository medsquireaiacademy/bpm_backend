const GatePassService = require('../services/gate-pass.service');
const GatePassRequest = require('../models/GatePassRequest.model');
const TenancyPrivacyBusinessService = require('../business-services/tenancy-privacy.business-service');
const { ROLES } = require('../config/constants');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/response');
const { getPaginationParams, buildPaginationMeta } = require('../utils/pagination');

class GatePassController {
  static async createRequest(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const result = await GatePassService.createRequest(req.body, req.user);
    return sendSuccess(res, result, 201);
  }

  static async listRequests(req, res) {
    const { page, limit, skip } = getPaginationParams(req.query);
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.propertyId) filter.propertyId = req.query.propertyId;
    if (req.user?.role === ROLES.RESIDENT) {
      const privacy = await TenancyPrivacyBusinessService.resolveResidentPrivacy(req);
      if (privacy.restricted) {
        return sendSuccess(res, [], 200, { pagination: buildPaginationMeta(0, page, limit) });
      }
      const flatOr = [];
      if (req.user.householdId) flatOr.push({ householdId: String(req.user.householdId) });
      if (req.user.flatNumber) flatOr.push({ flatNumber: String(req.user.flatNumber) });
      if (req.user.userId) flatOr.push({ 'requestedBy.userId': String(req.user.userId) });
      const andClauses = [];
      if (req.user.propertyId) andClauses.push({ propertyId: String(req.user.propertyId) });
      andClauses.push({ $or: flatOr.length > 0 ? flatOr : [{ householdId: '__NONE__' }] });
      filter.$and = andClauses;
    }

    const [items, total] = await Promise.all([
      GatePassRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('issuedPassId')
        .lean(),
      GatePassRequest.countDocuments(filter)
    ]);

    return sendSuccess(res, items, 200, { pagination: buildPaginationMeta(total, page, limit) });
  }

  static async getRequestById(req, res) {
    const query = req.params.id.startsWith('GPR-') ? { publicId: req.params.id } : { _id: req.params.id };
    const item = await GatePassRequest.findOne(query).populate('issuedPassId');
    if (item && req.user?.role === ROLES.RESIDENT) {
      await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
      const sameProperty =
        !req.user.propertyId || !item.propertyId || String(item.propertyId) === String(req.user.propertyId);
      const sameHousehold = req.user.householdId && String(item.householdId) === String(req.user.householdId);
      const sameFlat =
        req.user.flatNumber &&
        item.flatNumber &&
        String(item.flatNumber).trim().toLowerCase() === String(req.user.flatNumber).trim().toLowerCase();
      const sameUser = item.requestedBy?.userId === req.user.userId;
      if (!sameProperty || (!sameHousehold && !sameFlat && !sameUser)) {
        throw ApiError.forbidden('You are not authorized to access another household gate pass request.');
      }
    }
    return sendSuccess(res, item, 200);
  }

  static async approveRequest(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const result = await GatePassService.approveRequest(req.params.id, req.user);
    return sendSuccess(res, result, 200);
  }

  static async rejectRequest(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const result = await GatePassService.rejectRequest(req.params.id, req.body.reason, req.user);
    return sendSuccess(res, result, 200);
  }

  static async listPasses(req, res) {
    const filters = { ...req.query };
    if (req.user?.role === ROLES.RESIDENT) {
      const privacy = await TenancyPrivacyBusinessService.resolveResidentPrivacy(req);
      if (privacy.restricted) {
        const { page, limit } = getPaginationParams(req.query);
        return sendSuccess(res, [], 200, { pagination: buildPaginationMeta(0, page, limit) });
      }
      filters.residentScope = {
        propertyId: req.user.propertyId ? String(req.user.propertyId) : undefined,
        householdId: req.user.householdId ? String(req.user.householdId) : undefined,
        flatNumber: req.user.flatNumber ? String(req.user.flatNumber) : undefined
      };
    }
    const result = await GatePassService.list(filters, req.query);
    return sendSuccess(res, result.items, 200, { pagination: result.pagination });
  }

  static async getPassById(req, res) {
    const item = await GatePassService.getById(req.params.id);
    if (req.user?.role === ROLES.RESIDENT) {
      await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
      const sameProperty =
        !req.user.propertyId || !item.propertyId || String(item.propertyId) === String(req.user.propertyId);
      const sameHousehold = req.user.householdId && String(item.householdId) === String(req.user.householdId);
      const sameFlat =
        req.user.flatNumber &&
        item.flatNumber &&
        String(item.flatNumber).trim().toLowerCase() === String(req.user.flatNumber).trim().toLowerCase();
      if (!sameProperty || (!sameHousehold && !sameFlat)) {
        throw ApiError.forbidden('You are not authorized to access another household gate pass.');
      }
    }
    return sendSuccess(res, item, 200);
  }

  static async revokePass(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const item = await GatePassService.revokePass(req.params.id, req.body.reason, req.user);
    return sendSuccess(res, item, 200);
  }
}

module.exports = GatePassController;

