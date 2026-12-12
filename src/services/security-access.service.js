const GatePass = require('../models/GatePass.model');
const GatePassRequest = require('../models/GatePassRequest.model');
const GateAccessEvent = require('../models/GateAccessEvent.model');
const { GATE_ACCESS_EVENT, GATE_PASS_STATUS, GATE_PASS_REQUEST_STATUS } = require('../config/constants');
const GatePassVerificationBusinessService = require('../business-services/gate-pass-verification.business-service');
const AccessDecisionBusinessService = require('../business-services/access-decision.business-service');
const GatePassService = require('./gate-pass.service');
const AuditService = require('./audit.service');
const OutboxService = require('./outbox.service');
const ApiError = require('../utils/ApiError');
const { sha256 } = require('../utils/crypto');

class SecurityAccessService {
  /**
   * Guard registers visitor arrival at the gate (requires resident approval)
   */
  static async registerVisitorArrival(payload, guardUser) {
    const publicId = await GatePassService.generateRequestId();
    const propertyId = payload.propertyId || guardUser.propertyId || 'PROP-SECURITY-01';

    const accessRequest = await GatePassRequest.create({
      publicId,
      source: { application: 'SECURITY' },
      requestType: 'SECURITY_ARRIVAL',
      propertyId,
      householdId: payload.householdId || (payload.flatNumber ? `flat-${payload.flatNumber}` : undefined),
      apartmentName: payload.apartmentName || '',
      blockName: payload.blockName || '',
      floorName: payload.floorName || '',
      flatNumber: payload.flatNumber,
      residentName: payload.residentName || '',
      residentPhone: payload.residentPhone || '',
      requestedBy: {
        userId: guardUser.userId,
        name: guardUser.name || 'Guard',
        role: guardUser.role
      },
      visitor: {
        name: payload.visitorName,
        phone: payload.phone,
        organization: payload.organization || '',
        vehicleNumber: payload.vehicleNumber,
        purpose: payload.purpose || 'Visitor Arrival',
        category: payload.category || 'VISITOR',
        photoUrl: payload.photoUrl || ''
      },
      validFrom: new Date(),
      validUntil: new Date(Date.now() + 4 * 60 * 60 * 1000), // 4 hours window
      accessGate: payload.gateId || 'Main Gate',
      approval: {
        required: true,
        status: 'PENDING'
      },
      status: GATE_PASS_REQUEST_STATUS.PENDING_APPROVAL
    });

    await AuditService.log({
      aggregateType: 'GatePassRequest',
      aggregateId: accessRequest.publicId,
      propertyId,
      actorId: guardUser.userId,
      action: 'GUARD_REGISTER_ARRIVAL',
      toStatus: accessRequest.status
    });

    await OutboxService.publish({
      eventType: 'gate-access.arrival-pending-approval',
      aggregateType: 'GatePassRequest',
      aggregateId: accessRequest.publicId,
      payload: {
        publicId: accessRequest.publicId,
        visitorName: accessRequest.visitor.name,
        flatNumber: accessRequest.flatNumber
      },
      destination: 'RESIDENCE'
    });

    return accessRequest;
  }

  /**
   * Resident approves or rejects visitor arrival
   */
  static async recordResidentDecision(requestId, { decision, reason }, residentUser) {
    const query = requestId.startsWith('GPR-') ? { publicId: requestId } : { _id: requestId };
    const accessRequest = await GatePassRequest.findOne(query);
    if (!accessRequest) {
      throw ApiError.notFound('Arrival access request not found');
    }

    AccessDecisionBusinessService.assertResidentDecisionAuthorization(accessRequest, residentUser);

    if (decision === 'APPROVE') {
      const { request, issuedPass } = await GatePassService.approveRequest(requestId, residentUser);

      await OutboxService.publish({
        eventType: 'gate-access.arrival-approved',
        aggregateType: 'GatePassRequest',
        aggregateId: request.publicId,
        payload: { publicId: request.publicId, passPublicId: issuedPass.publicId, decision: 'APPROVED' },
        destination: 'SECURITY'
      });

      return { decision: 'APPROVED', request, issuedPass };
    } else {
      const request = await GatePassService.rejectRequest(requestId, reason || 'Entry denied by resident', residentUser);

      await OutboxService.publish({
        eventType: 'gate-access.arrival-rejected',
        aggregateType: 'GatePassRequest',
        aggregateId: request.publicId,
        payload: { publicId: request.publicId, decision: 'REJECTED', reason },
        destination: 'SECURITY'
      });

      return { decision: 'REJECTED', request };
    }
  }

  /**
   * Verify gate pass token or OTP at the gate
   */
  static async verifyPass({ token, qrPayload, otp, gateId = 'Main Gate', propertyId }, guardUser) {
    let resolvedToken = token ? String(token).trim() : '';
    let resolvedOtp = otp ? String(otp).trim() : '';

    const rawQr = qrPayload ? String(qrPayload).trim() : resolvedToken;
    if (rawQr && rawQr.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawQr);
        if (parsed.token) resolvedToken = String(parsed.token).trim();
        else if (parsed.otp && !resolvedOtp) resolvedOtp = String(parsed.otp).trim();
      } catch {
        // treat as raw token
      }
    }

    let pass = null;
    if (resolvedToken) {
      const hashed = sha256(resolvedToken);
      pass = await GatePass.findOne({ tokenHash: hashed });
      // Fallback: if guard pasted a numeric OTP into QR box, try OTP hash too
      if (!pass && /^\d{4,6}$/.test(resolvedToken)) {
        pass = await GatePass.findOne({ otpHash: sha256(resolvedToken) }).sort({ createdAt: -1 });
        if (pass) {
          resolvedOtp = resolvedToken;
          resolvedToken = '';
        }
      }
    } else if (resolvedOtp) {
      const hashed = sha256(resolvedOtp);
      pass = await GatePass.findOne({ otpHash: hashed }).sort({ createdAt: -1 });
    }

    const verification = GatePassVerificationBusinessService.verifyPass(pass, {
      token: resolvedToken || undefined,
      otp: resolvedOtp || undefined,
      propertyId: propertyId || undefined
    });

    // Record access attempt event
    await GateAccessEvent.create({
      passId: pass ? pass._id : undefined,
      passPublicId: pass ? pass.publicId : undefined,
      propertyId: pass ? pass.propertyId : (propertyId || 'UNKNOWN'),
      gateId,
      guardId: guardUser.userId,
      guardName: guardUser.name,
      eventType: verification.allowed ? GATE_ACCESS_EVENT.VERIFY_ALLOWED : GATE_ACCESS_EVENT.VERIFY_DENIED,
      decisionCode: verification.code,
      metadata: { verificationMessage: verification.message }
    });

    const safePass = pass ? pass.toObject() : null;
    if (safePass) {
      delete safePass.tokenHash;
      delete safePass.otpHash;
    }

    return {
      allowed: verification.allowed,
      code: verification.code,
      message: verification.message,
      pass: safePass
    };
  }

  static async resolvePassOrRequest(passId) {
    if (passId.startsWith('GPR-')) {
      const req = await GatePassRequest.findOne({ publicId: passId });
      if (!req) throw ApiError.notFound('Gate pass request not found');
      if (!req.issuedPassId) {
        if (req.status === GATE_PASS_REQUEST_STATUS.REJECTED) {
          throw ApiError.conflict('Entry denied: Resident rejected this arrival request.');
        }
        throw ApiError.conflict('Waiting for resident approval before gate entry.');
      }
      const linkedPass = await GatePass.findById(req.issuedPassId);
      if (!linkedPass) throw ApiError.notFound('Issued gate pass not found');
      return linkedPass;
    }
    const query = passId.startsWith('GP-') ? { publicId: passId } : { _id: passId };
    const pass = await GatePass.findOne(query);
    if (!pass) throw ApiError.notFound('Gate pass not found');
    return pass;
  }

  /**
   * Check in / grant entry at gate
   */
  static async checkIn(passId, { gateId = 'Main Gate', remarks }, guardUser) {
    const pass = await this.resolvePassOrRequest(passId);

    const verification = GatePassVerificationBusinessService.verifyPass(pass);
    if (!verification.allowed) {
      throw ApiError.conflict(`Entry denied: ${verification.message}`);
    }

    pass.entryCount += 1;
    pass.checkedInAt = pass.checkedInAt || new Date();
    if (pass.usagePolicy === 'SINGLE_ENTRY') {
      pass.status = GATE_PASS_STATUS.USED;
    }
    await pass.save();

    const event = await GateAccessEvent.create({
      passId: pass._id,
      passPublicId: pass.publicId,
      propertyId: pass.propertyId,
      gateId,
      guardId: guardUser.userId,
      guardName: guardUser.name,
      eventType: GATE_ACCESS_EVENT.CHECKED_IN,
      decisionCode: 'CHECKED_IN_ALLOWED',
      metadata: { remarks, entryCount: pass.entryCount }
    });

    await OutboxService.publish({
      eventType: 'gate-access.checked-in',
      aggregateType: 'GatePass',
      aggregateId: pass.publicId,
      payload: { publicId: pass.publicId, entryCount: pass.entryCount },
      destination: 'ALL'
    });

    return { pass, event };
  }

  /**
   * Check out / record departure at gate
   */
  static async checkOut(passId, { gateId = 'Main Gate', remarks }, guardUser) {
    const pass = await this.resolvePassOrRequest(passId);
    pass.checkedOutAt = new Date();
    await pass.save();

    const event = await GateAccessEvent.create({
      passId: pass._id,
      passPublicId: pass.publicId,
      propertyId: pass.propertyId,
      gateId,
      guardId: guardUser.userId,
      guardName: guardUser.name,
      eventType: GATE_ACCESS_EVENT.CHECKED_OUT,
      decisionCode: 'CHECKED_OUT',
      metadata: { remarks }
    });

    await OutboxService.publish({
      eventType: 'gate-access.checked-out',
      aggregateType: 'GatePass',
      aggregateId: pass.publicId,
      payload: { publicId: pass.publicId },
      destination: 'ALL'
    });

    return { event };
  }

  /**
   * Guard rings/nudges the target resident on the Residence App for pending arrival
   */
  static async ringResident(requestId, guardUser) {
    const query = requestId.startsWith('GPR-') ? { publicId: requestId } : { _id: requestId };
    const accessRequest = await GatePassRequest.findOne(query);
    if (!accessRequest) {
      throw ApiError.notFound('Arrival access request not found');
    }

    accessRequest.ringCount = (accessRequest.ringCount || 0) + 1;
    accessRequest.lastRingAt = new Date();
    await accessRequest.save();

    await AuditService.log({
      aggregateType: 'GatePassRequest',
      aggregateId: accessRequest.publicId,
      propertyId: accessRequest.propertyId,
      actorId: guardUser.userId,
      action: 'GUARD_RING_RESIDENT',
      toStatus: accessRequest.status
    });

    await OutboxService.publish({
      eventType: 'gate-access.resident-ring',
      aggregateType: 'GatePassRequest',
      aggregateId: accessRequest.publicId,
      payload: {
        publicId: accessRequest.publicId,
        visitorName: accessRequest.visitor?.name,
        flatNumber: accessRequest.flatNumber,
        residentName: accessRequest.residentName,
        ringCount: accessRequest.ringCount,
        lastRingAt: accessRequest.lastRingAt
      },
      destination: 'RESIDENCE'
    });

    return {
      publicId: accessRequest.publicId,
      ringCount: accessRequest.ringCount,
      lastRingAt: accessRequest.lastRingAt,
      residentName: accessRequest.residentName || '',
      residentPhone: accessRequest.residentPhone || '',
      flatNumber: accessRequest.flatNumber || ''
    };
  }
}

module.exports = SecurityAccessService;

