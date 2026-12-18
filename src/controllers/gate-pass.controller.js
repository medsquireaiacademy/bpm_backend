const GatePassService = require('../services/gate-pass.service');
const GatePassRequest = require('../models/GatePassRequest.model');
const GatePass = require('../models/GatePass.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const TenancyPrivacyBusinessService = require('../business-services/tenancy-privacy.business-service');
const { ROLES, GATE_PASS_STATUS, GATE_PASS_REQUEST_STATUS } = require('../config/constants');
const ApiError = require('../utils/ApiError');
const { sendSuccess } = require('../utils/response');
const { getPaginationParams, buildPaginationMeta } = require('../utils/pagination');

function buildResidentScopeFilter(user = {}) {
  const flatOr = [];
  if (user.householdId) flatOr.push({ householdId: String(user.householdId) });
  if (user.flatNumber) flatOr.push({ flatNumber: String(user.flatNumber) });
  if (user.userId) flatOr.push({ 'requestedBy.userId': String(user.userId) });
  const andClauses = [];
  if (user.propertyId) andClauses.push({ propertyId: String(user.propertyId) });
  andClauses.push({ $or: flatOr.length > 0 ? flatOr : [{ householdId: '__NONE__' }] });
  return { $and: andClauses };
}

class GatePassController {
  static async createRequest(req, res) {
    await TenancyPrivacyBusinessService.assertNotPrivacyRestricted(req);
    const result = await GatePassService.createRequest(req.body, req.user);
    return sendSuccess(res, result, 201);
  }

  /**
   * Fast Dashboard Summary: returns only counts + top N (default 5) recent arrival requests without heavy photo blobs.
   */
  static async dashboardSummary(req, res) {
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 10) : 5;

    if (req.user?.role === ROLES.RESIDENT) {
      const privacy = await TenancyPrivacyBusinessService.resolveResidentPrivacy(req);
      if (privacy.restricted) {
        return sendSuccess(
          res,
          {
            counts: { pendingVisitors: 0, activePasses: 0, activeServices: 0 },
            recentRequests: []
          },
          200
        );
      }
    }

    const propId = req.user?.propertyId ? String(req.user.propertyId) : '';
    const hhId = req.user?.householdId ? String(req.user.householdId) : '';
    const flatNo = req.user?.flatNumber ? String(req.user.flatNumber).trim() : '';
    const userId = req.user?.userId ? String(req.user.userId) : '';

    const requestFilter =
      req.user?.role === ROLES.RESIDENT
        ? buildResidentScopeFilter(req.user)
        : propId
          ? { propertyId: propId }
          : {};

    const visitedPassDocs = await GatePass.find({
      ...(propId ? { propertyId: propId } : {}),
      $or: [{ checkedInAt: { $ne: null } }, { checkedOutAt: { $ne: null } }, { status: GATE_PASS_STATUS.USED }]
    })
      .select('_id')
      .lean();
    const visitedPassIds = visitedPassDocs.map((p) => p._id);

    const arrivalScope = {
      $and: [
        requestFilter,
        {
          $or: [
            { requestType: 'SECURITY_ARRIVAL' },
            { 'source.application': 'SECURITY' },
            ...(visitedPassIds.length > 0 ? [{ issuedPassId: { $in: visitedPassIds } }] : [])
          ]
        }
      ]
    };

    const passOr = [];
    if (hhId) passOr.push({ householdId: hhId });
    if (flatNo) passOr.push({ flatNumber: flatNo });
    const passFilter =
      req.user?.role === ROLES.RESIDENT
        ? {
            $and: [
              ...(propId ? [{ propertyId: propId }] : []),
              { $or: passOr.length > 0 ? passOr : [{ householdId: '__NONE__' }] }
            ],
            status: GATE_PASS_STATUS.ACTIVE
          }
        : { ...(propId ? { propertyId: propId } : {}), status: GATE_PASS_STATUS.ACTIVE };

    const serviceOr = [];
    if (hhId) serviceOr.push({ 'property.householdId': hhId });
    if (flatNo) {
      serviceOr.push(
        propId
          ? { 'property.propertyId': propId, 'property.flatNumber': flatNo }
          : { 'property.flatNumber': flatNo }
      );
    }
    if (userId) serviceOr.push({ 'requester.userId': userId });
    const serviceFilter =
      req.user?.role === ROLES.RESIDENT
        ? {
            $and: [
              { $or: serviceOr.length > 0 ? serviceOr : [{ 'property.householdId': '__NONE__' }] },
              { status: { $nin: ['CLOSED', 'CANCELLED', 'REJECTED', 'RESOLVED'] } }
            ]
          }
        : {
            ...(propId ? { 'property.propertyId': propId } : {}),
            status: { $nin: ['CLOSED', 'CANCELLED', 'REJECTED', 'RESOLVED'] }
          };

    const [pendingVisitors, activePasses, activeServices, recentRequests] = await Promise.all([
      GatePassRequest.countDocuments({
        $and: [
          arrivalScope,
          { status: GATE_PASS_REQUEST_STATUS.PENDING_APPROVAL }
        ]
      }),
      GatePass.countDocuments(passFilter),
      ServiceRequest.countDocuments(serviceFilter),
      GatePassRequest.find(arrivalScope)
        .select('-visitor.photoUrl')
        .sort({ createdAt: -1 })
        .limit(limit)
        .populate('issuedPassId', '-tokenHash -otpHash')
        .lean()
    ]);

    return sendSuccess(
      res,
      {
        counts: { pendingVisitors, activePasses, activeServices },
        recentRequests
      },
      200
    );
  }

  static async listRequests(req, res) {
    const { page, limit, skip } = getPaginationParams(req.query);
    const includePhoto = String(req.query.includePhoto || '').toLowerCase() === 'true';
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.propertyId) filter.propertyId = req.query.propertyId;
    if (req.user?.role === ROLES.RESIDENT) {
      const privacy = await TenancyPrivacyBusinessService.resolveResidentPrivacy(req);
      if (privacy.restricted) {
        return sendSuccess(res, [], 200, { pagination: buildPaginationMeta(0, page, limit) });
      }
      Object.assign(filter, buildResidentScopeFilter(req.user));
    }

    const findQuery = GatePassRequest.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('issuedPassId', '-tokenHash -otpHash');

    if (!includePhoto) {
      findQuery.select('-visitor.photoUrl');
    }

    const [items, total] = await Promise.all([
      findQuery.lean(),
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

