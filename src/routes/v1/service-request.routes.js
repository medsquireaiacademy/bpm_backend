const express = require('express');
const router = express.Router();
const ServiceRequestController = require('../../controllers/service-request.controller');
const authenticate = require('../../middleware/authenticate.middleware');
const authorize = require('../../middleware/authorize.middleware');
const validate = require('../../middleware/validate.middleware');
const asyncHandler = require('../../utils/async-handler');
const { ROLES } = require('../../config/constants');
const {
  holdResumeSchema,
  statusUpdateSchema,
  createServiceRequestSchema,
  updateServiceRequestSchema
} = require('../../validators/service-request.schemas');

router.use(authenticate);

router.get('/', asyncHandler(ServiceRequestController.list));
router.post(
  '/',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  validate(createServiceRequestSchema),
  asyncHandler(ServiceRequestController.create)
);
router.get('/:id', asyncHandler(ServiceRequestController.getById));
router.patch(
  '/:id',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  validate(updateServiceRequestSchema),
  asyncHandler(ServiceRequestController.update)
);
router.put(
  '/:id',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  validate(updateServiceRequestSchema),
  asyncHandler(ServiceRequestController.update)
);
router.patch(
  '/:id/status',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  validate(statusUpdateSchema),
  asyncHandler(ServiceRequestController.updateStatus)
);
router.delete(
  '/:id',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT),
  asyncHandler(ServiceRequestController.remove)
);

// RWA President & Vice President Approvals
router.post(
  '/:id/approve',
  authorize(ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT),
  asyncHandler(ServiceRequestController.approve)
);

router.post(
  '/:id/reject',
  authorize(ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT),
  asyncHandler(ServiceRequestController.reject)
);

// Hold and Resume
router.post(
  '/:id/hold',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR),
  validate(holdResumeSchema),
  asyncHandler(ServiceRequestController.hold)
);

router.post(
  '/:id/resume',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR),
  asyncHandler(ServiceRequestController.resume)
);

// Resolution and Closure
router.post(
  '/:id/resolve',
  authorize(ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  asyncHandler(ServiceRequestController.resolve)
);

router.post(
  '/:id/close',
  authorize(ROLES.RESIDENT, ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  asyncHandler(ServiceRequestController.close)
);

router.post(
  '/:id/reopen',
  authorize(ROLES.RESIDENT, ROLES.AGENCY_ADMIN, ROLES.AGENCY_SUPERVISOR, ROLES.RWA_PRESIDENT, ROLES.RWA_VICE_PRESIDENT, ROLES.RWA_MANAGER),
  asyncHandler(ServiceRequestController.reopen)
);

module.exports = router;

