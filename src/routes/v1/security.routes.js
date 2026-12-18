const express = require('express');
const router = express.Router();
const SecurityController = require('../../controllers/security.controller');
const GatePassRequest = require('../../models/GatePassRequest.model');
const GatePass = require('../../models/GatePass.model');
const authenticate = require('../../middleware/authenticate.middleware');
const authorize = require('../../middleware/authorize.middleware');
const validate = require('../../middleware/validate.middleware');
const asyncHandler = require('../../utils/async-handler');
const { ROLES } = require('../../config/constants');
const { sendSuccess } = require('../../utils/response');
const { getPaginationParams, buildPaginationMeta } = require('../../utils/pagination');
const {
  verifyGatePassSchema,
  gateAccessActionSchema,
  residentDecisionSchema
} = require('../../validators/gate-pass.schemas');
const { securityAccessRequestSchema } = require('../../validators/integration.schemas');

router.use(authenticate);

// Guard & Supervisor counts / unified paginated passes (newest first)
router.get('/counts', asyncHandler(SecurityController.getCounts));
router.get('/passes', asyncHandler(SecurityController.listUnifiedPasses));

function resolveDateBounds(dateStr, tzOffsetRaw) {
  const clean = String(dateStr || '').trim();
  if (!clean) return null;
  let ymd = clean;
  const tzOffsetMin = Number.isFinite(Number(tzOffsetRaw)) ? Number(tzOffsetRaw) : -330; // default IST UTC+5:30 if omitted
  if (clean.toLowerCase() === 'today') {
    const localNow = new Date(Date.now() - tzOffsetMin * 60000);
    ymd = localNow.toISOString().slice(0, 10);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  // local midnight in UTC ms = Date.UTC(y, m-1, d) + tzOffsetMin * 60000
  const startMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0) + tzOffsetMin * 60000;
  const endMs = Date.UTC(y, m - 1, d, 23, 59, 59, 999) + tzOffsetMin * 60000;
  return { start: new Date(startMs), end: new Date(endMs), ymd };
}

// Guard routes
router.get(
  '/access-requests',
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = getPaginationParams(req.query, 10, 100);
    const baseFilter = {};
    if (req.query.status) baseFilter.status = req.query.status;
    if (req.query.propertyId) baseFilter.propertyId = req.query.propertyId;
    if (req.query.flatNumber) baseFilter.flatNumber = req.query.flatNumber;
    if (req.query.communityId) baseFilter.communityId = req.query.communityId;

    const queue = String(req.query.queue || '').trim().toLowerCase();
    const search = String(req.query.search || '').trim();
    const includePhoto = String(req.query.includePhoto || '').toLowerCase() === 'true';
    const dateBounds = resolveDateBounds(req.query.date || req.query.outDate, req.query.tzOffsetMinutes);

    const andClauses = [{ ...baseFilter }];

    if (queue === 'pending' || queue === 'in' || queue === 'out') {
      const passScope = req.query.propertyId ? { propertyId: String(req.query.propertyId) } : {};
      const gatePasses = await GatePass.find(passScope)
        .select('_id status checkedInAt checkedOutAt')
        .lean();

      const outPassIds = [];
      const outDatePassIds = [];
      const inPassIds = [];
      for (const p of gatePasses) {
        if (p.checkedOutAt) {
          outPassIds.push(p._id);
          if (dateBounds) {
            const outMs = new Date(p.checkedOutAt).getTime();
            if (outMs >= dateBounds.start.getTime() && outMs <= dateBounds.end.getTime()) {
              outDatePassIds.push(p._id);
            }
          }
        } else if (p.checkedInAt || String(p.status || '').toUpperCase() === 'USED') {
          inPassIds.push(p._id);
        }
      }

      if (queue === 'out') {
        if (dateBounds) {
          const orOutToday = [
            { status: 'CHECKEDOUT', updatedAt: { $gte: dateBounds.start, $lte: dateBounds.end } }
          ];
          if (outDatePassIds.length > 0) {
            orOutToday.push({ issuedPassId: { $in: outDatePassIds } });
          }
          andClauses.push({ $or: orOutToday });
        } else {
          const orOut = [{ status: 'CHECKEDOUT' }];
          if (outPassIds.length > 0) orOut.push({ issuedPassId: { $in: outPassIds } });
          andClauses.push({ $or: orOut });
        }
      } else if (queue === 'in') {
        andClauses.push({ status: { $ne: 'CHECKEDOUT' } });
        if (outPassIds.length > 0) {
          andClauses.push({ issuedPassId: { $nin: outPassIds } });
        }
        const orIn = [{ status: 'CHECKEDIN' }];
        if (inPassIds.length > 0) orIn.push({ issuedPassId: { $in: inPassIds } });
        andClauses.push({ $or: orIn });
      } else {
        // pending = actual gate arrivals waiting for resident approval or guard check-in (exclude unarrived Residence OTP pre-passes)
        andClauses.push({
          $or: [
            { requestType: 'SECURITY_ARRIVAL' },
            { 'source.application': 'SECURITY' }
          ]
        });
        andClauses.push({ status: { $nin: ['CHECKEDIN', 'CHECKEDOUT'] } });
        const nonPendingPassIds = [...inPassIds, ...outPassIds];
        if (nonPendingPassIds.length > 0) {
          andClauses.push({ issuedPassId: { $nin: nonPendingPassIds } });
        }
      }
    } else if (dateBounds) {
      andClauses.push({ createdAt: { $gte: dateBounds.start, $lte: dateBounds.end } });
    }

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      andClauses.push({
        $or: [
          { publicId: rx },
          { flatNumber: rx },
          { 'visitor.name': rx },
          { 'visitor.vehicleNumber': rx },
          { 'visitor.organization': rx }
        ]
      });
    }

    const mongoFilter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

    // Exclude base64 visitor.photoUrl on list queries so responses stay <10KB and <500ms;
    // detail lookup GET /access-requests/:id returns photoUrl on demand.
    const findQuery = GatePassRequest.find(mongoFilter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('issuedPassId', '-tokenHash -otpHash');

    if (!includePhoto) {
      findQuery.select('-visitor.photoUrl');
    }

    const [requests, total] = await Promise.all([
      findQuery.lean(),
      GatePassRequest.countDocuments(mongoFilter)
    ]);

    return sendSuccess(res, { items: requests, pagination: buildPaginationMeta(total, page, limit) }, 200);
  })
);

router.post(
  '/access-requests',
  authorize(ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.AGENCY_SUPERVISOR, ROLES.SECURITY_ADMIN),
  validate(securityAccessRequestSchema),
  asyncHandler(SecurityController.registerArrival)
);

router.post(
  '/access-requests/:id/ring',
  authorize(ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.AGENCY_SUPERVISOR, ROLES.SECURITY_ADMIN),
  asyncHandler(SecurityController.ringResident)
);

router.get(
  '/access-requests/:id',
  asyncHandler(async (req, res) => {
    const query = req.params.id.startsWith('GPR-') ? { publicId: req.params.id } : { _id: req.params.id };
    const request = await GatePassRequest.findOne(query).populate('issuedPassId');
    return sendSuccess(res, request, 200);
  })
);

router.post(
  '/gate-passes/verify',
  authorize(ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.AGENCY_SUPERVISOR, ROLES.SECURITY_ADMIN),
  validate(verifyGatePassSchema),
  asyncHandler(SecurityController.verifyPass)
);

router.post(
  '/gate-passes/:id/check-in',
  authorize(ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.AGENCY_SUPERVISOR, ROLES.SECURITY_ADMIN),
  validate(gateAccessActionSchema),
  asyncHandler(SecurityController.checkIn)
);

router.post(
  '/gate-passes/:id/check-out',
  authorize(ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.AGENCY_SUPERVISOR, ROLES.SECURITY_ADMIN),
  validate(gateAccessActionSchema),
  asyncHandler(SecurityController.checkOut)
);

// Resident decision route
router.post(
  '/resident/access-requests/:id/decision',
  authorize(ROLES.RESIDENT, ROLES.AGENCY_ADMIN, ROLES.SECURITY_ADMIN),
  validate(residentDecisionSchema),
  asyncHandler(SecurityController.recordResidentDecision)
);

module.exports = router;

