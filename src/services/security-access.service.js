const GatePass = require('../models/GatePass.model');
const GatePassRequest = require('../models/GatePassRequest.model');
const GateAccessEvent = require('../models/GateAccessEvent.model');
const { GATE_ACCESS_EVENT, GATE_PASS_STATUS, GATE_PASS_REQUEST_STATUS } = require('../config/constants');
const { getPaginationParams, buildPaginationMeta } = require('../utils/pagination');
const GatePassVerificationBusinessService = require('../business-services/gate-pass-verification.business-service');
const AccessDecisionBusinessService = require('../business-services/access-decision.business-service');
const GatePassService = require('./gate-pass.service');
const AuditService = require('./audit.service');
const OutboxService = require('./outbox.service');
const PushService = require('./push.service');
const SocketService = require('../realtime/socket.service');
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

    SocketService.emitNewGatePassRequest(accessRequest, { isRing: false });
    PushService.notifyResidentArrival(accessRequest, { isRing: false }).catch(() => {});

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

      SocketService.emitGatePassDecision(request, 'APPROVE', issuedPass);
      PushService.notifySecurityDecision(request, 'APPROVE', issuedPass).catch(() => {});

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

      SocketService.emitGatePassDecision(request, 'REJECT');
      PushService.notifySecurityDecision(request, 'REJECT').catch(() => {});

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

  static async resolvePassOrRequest(passId, guardUser = null) {
    if (passId.startsWith('GPR-')) {
      const req = await GatePassRequest.findOne({ publicId: passId });
      if (!req) throw ApiError.notFound('Gate pass request not found');
      if (!req.issuedPassId) {
        if (req.status === GATE_PASS_REQUEST_STATUS.REJECTED) {
          throw ApiError.conflict('Entry denied: Resident rejected this arrival request.');
        }
        const actorRole = String(guardUser?.role || guardUser?.rawRole || '').toUpperCase();
        const isSupervisorOrAdmin =
          actorRole.includes('SUPERVISOR') ||
          actorRole.includes('SECURITY_ADMIN') ||
          actorRole.includes('SUPER_ADMIN');
        if (isSupervisorOrAdmin) {
          req.status = GATE_PASS_REQUEST_STATUS.APPROVED;
          req.approval = {
            required: false,
            status: 'APPROVED',
            approverId: guardUser.userId,
            approverName: guardUser.name || 'Security Supervisor',
            decidedAt: new Date(),
            reason: 'Allowed directly by Security Supervisor'
          };
          await GatePassService.issuePassFromRequest(req, guardUser);
          const refreshed = await GatePassRequest.findOne({ publicId: passId });
          const issuedPass = await GatePass.findById(refreshed.issuedPassId);
          if (!issuedPass) throw ApiError.notFound('Issued gate pass not found');
          return issuedPass;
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
    const pass = await this.resolvePassOrRequest(passId, guardUser);

    const verification = GatePassVerificationBusinessService.verifyPass(pass);
    if (!verification.allowed) {
      throw ApiError.conflict(`Entry denied: ${verification.message}`);
    }

    pass.entryCount += 1;
    pass.checkedInAt = pass.checkedInAt || new Date();
    pass.checkedInBy = guardUser.userId;
    pass.checkedInByName = guardUser.name || '';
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

    SocketService.emitGatePassMovement('gatePassCheckedIn', pass, event);
    PushService.notifyResidentMovement('gatePassCheckedIn', pass).catch(() => {});

    return { pass, event };
  }

  /**
   * Check out / record departure at gate
   */
  static async checkOut(passId, { gateId = 'Main Gate', remarks }, guardUser) {
    const pass = await this.resolvePassOrRequest(passId, guardUser);
    pass.checkedOutAt = new Date();
    pass.checkedOutBy = guardUser.userId;
    pass.checkedOutByName = guardUser.name || '';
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

    SocketService.emitGatePassMovement('gatePassCheckedOut', pass, event);
    PushService.notifyResidentMovement('gatePassCheckedOut', pass).catch(() => {});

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

    SocketService.emitNewGatePassRequest(accessRequest, { isRing: true });
    PushService.notifyResidentArrival(accessRequest, { isRing: true }).catch(() => {});

    return {
      publicId: accessRequest.publicId,
      ringCount: accessRequest.ringCount,
      lastRingAt: accessRequest.lastRingAt,
      residentName: accessRequest.residentName || '',
      residentPhone: accessRequest.residentPhone || '',
      flatNumber: accessRequest.flatNumber || ''
    };
  }

  static _isSecurityIssuer(sourceAppRaw, roleRaw) {
    const src = String(sourceAppRaw || '').toUpperCase();
    const role = String(roleRaw || '').toUpperCase();
    return src === 'SECURITY' || role.includes('SECURITY') || role.includes('SUPERVISOR') || role === 'GUARD';
  }

  static _derivePassStatus(p) {
    const rawStatus = String(p.status || 'ACTIVE').toUpperCase();
    if (rawStatus === 'REVOKED') return 'rejected';
    if (rawStatus === 'EXPIRED') return 'expired';
    if (p.checkedOutAt) return 'exited';
    if (p.checkedInAt || rawStatus === 'USED') return 'inside';
    return 'active';
  }

  static _deriveReqStatus(ar) {
    const rawStatus = String(ar.status || 'PENDING_APPROVAL').toUpperCase();
    if (rawStatus === 'REJECTED') return 'rejected';
    if (rawStatus === 'EXPIRED') return 'expired';
    if (rawStatus === 'APPROVED' || rawStatus === 'ISSUED') return 'active';
    return 'pending';
  }

  static async _loadUnifiedSecurityDocs(propertyId) {
    const baseFilter = propertyId ? { propertyId: String(propertyId) } : {};
    const [passes, unissuedRequests] = await Promise.all([
      GatePass.find(baseFilter)
        .select('-tokenHash -otpHash')
        .populate('requestId', 'publicId source requestedBy residentName residentPhone createdAt visitor.phone')
        .sort({ issuedAt: -1, createdAt: -1 })
        .lean(),
      GatePassRequest.find({
        ...baseFilter,
        $or: [{ issuedPassId: { $exists: false } }, { issuedPassId: null }]
      })
        .select('-visitor.photoUrl')
        .sort({ createdAt: -1 })
        .lean()
    ]);

    const unified = [];
    for (const p of passes) {
      const reqDoc = p.requestId && typeof p.requestId === 'object' ? p.requestId : null;
      const status = SecurityAccessService._derivePassStatus(p);
      const isSec = SecurityAccessService._isSecurityIssuer(
        p.sourceApplication || reqDoc?.source?.application,
        p.issuedByRole || reqDoc?.requestedBy?.role
      );
      const createdAt = p.issuedAt || p.createdAt || new Date(0);
      unified.push({
        kind: 'PASS',
        sortMs: new Date(createdAt).getTime(),
        createdAt,
        normStatus: status,
        isSecurityIssued: isSec,
        vehicleNumber: p.visitor?.vehicleNumber || '',
        searchBlob: [
          p.publicId,
          p.visitor?.name,
          p.apartmentName,
          p.flatNumber,
          p.visitor?.vehicleNumber,
          p.issuedByName,
          reqDoc?.requestedBy?.name,
          reqDoc?.residentName
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
        pass: p
      });
    }

    for (const ar of unissuedRequests) {
      const status = SecurityAccessService._deriveReqStatus(ar);
      const isSec = SecurityAccessService._isSecurityIssuer(
        ar.source?.application || 'SECURITY',
        ar.requestedBy?.role || 'SECURITY_GUARD'
      );
      const createdAt = ar.createdAt || new Date(0);
      unified.push({
        kind: 'REQUEST',
        sortMs: new Date(createdAt).getTime(),
        createdAt,
        normStatus: status,
        isSecurityIssued: isSec,
        vehicleNumber: ar.visitor?.vehicleNumber || '',
        searchBlob: [
          ar.publicId,
          ar.visitor?.name,
          ar.apartmentName,
          ar.blockName,
          ar.flatNumber,
          ar.visitor?.vehicleNumber,
          ar.requestedBy?.name,
          ar.residentName
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase(),
        request: ar
      });
    }

    unified.sort((a, b) => b.sortMs - a.sortMs);
    return unified;
  }

  static _resolveDateBounds(dateStr, tzOffsetRaw) {
    const clean = String(dateStr || '').trim();
    if (!clean) return null;
    const tzOffsetMin = Number.isFinite(Number(tzOffsetRaw)) ? Number(tzOffsetRaw) : -330;
    let ymd = clean;
    if (clean.toLowerCase() === 'today') {
      const localNow = new Date(Date.now() - tzOffsetMin * 60000);
      ymd = localNow.toISOString().slice(0, 10);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
    const [y, m, d] = ymd.split('-').map(Number);
    const startMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0) + tzOffsetMin * 60000;
    const endMs = Date.UTC(y, m - 1, d, 23, 59, 59, 999) + tzOffsetMin * 60000;
    return { startMs, endMs, ymd };
  }

  /**
   * Dedicated counts API (Mongo security pass, gate request & gate vehicle counts)
   */
  static async getCounts(query = {}) {
    const baseFilter = query.propertyId ? { propertyId: String(query.propertyId) } : {};
    const outDateBounds = SecurityAccessService._resolveDateBounds(query.outDate || query.date, query.tzOffsetMinutes);
    const [passes, allRequests] = await Promise.all([
      GatePass.find(baseFilter)
        .select('_id publicId status checkedInAt checkedOutAt sourceApplication issuedByRole visitor.vehicleNumber requestId')
        .populate('requestId', 'source requestedBy')
        .lean(),
      GatePassRequest.find(baseFilter)
        .select('_id status issuedPassId source requestedBy visitor.vehicleNumber updatedAt')
        .lean()
    ]);

    const passById = new Map();
    let openPending = 0;
    let insideCount = 0;
    let exitedCount = 0;
    let securityIssued = 0;
    let residentRwaIssued = 0;
    let gateVehiclesTotal = 0;
    let gateVehiclesInside = 0;
    let gateVehiclesExited = 0;
    let gateVehiclesOverstay = 0;

    let unarrivedPrePassCount = 0;

    for (const p of passes) {
      passById.set(String(p._id), p);
      const reqDoc = p.requestId && typeof p.requestId === 'object' ? p.requestId : null;
      const status = SecurityAccessService._derivePassStatus(p);
      const isSec = SecurityAccessService._isSecurityIssuer(
        p.sourceApplication || reqDoc?.source?.application,
        p.issuedByRole || reqDoc?.requestedBy?.role
      );
      if (!isSec && status === 'active') {
        unarrivedPrePassCount += 1;
        continue;
      }
      if (status === 'pending' || (status === 'active' && isSec)) openPending += 1;
      if (status === 'inside') insideCount += 1;
      if (status === 'exited') exitedCount += 1;
      if (isSec) securityIssued += 1;
      else residentRwaIssued += 1;

      // Count pass vehicles only after gate arrival / OTP check-in (exclude unused Residence OTP pre-passes)
      const hasArrived = isSec || status === 'inside' || status === 'exited' || Boolean(p.checkedInAt || p.checkedOutAt);
      if (p.visitor?.vehicleNumber && hasArrived) {
        gateVehiclesTotal += 1;
        if (status === 'exited') gateVehiclesExited += 1;
        else if (status === 'expired') gateVehiclesOverstay += 1;
        else if (status === 'inside') gateVehiclesInside += 1;
      }
    }

    let guardPending = 0;
    let guardIn = 0;
    let guardOut = 0;
    let guardTotal = 0;

    for (const a of allRequests) {
      const issuedPass = a.issuedPassId ? passById.get(String(a.issuedPassId)) || null : null;
      const rawStatus = String(a.status || '').toUpperCase();
      const passStatus = String(issuedPass?.status || '').toUpperCase();
      const checkedOut = Boolean(issuedPass?.checkedOutAt || rawStatus === 'CHECKEDOUT');
      const checkedIn = !checkedOut && Boolean(issuedPass?.checkedInAt || passStatus === 'USED' || rawStatus === 'CHECKEDIN');
      const isSecReq =
        SecurityAccessService._isSecurityIssuer(a.source?.application, a.requestedBy?.role) ||
        String(a.requestType || '').toUpperCase() === 'SECURITY_ARRIVAL';

      // Unarrived Residence/RWA OTP pre-passes stay out of Guard Pending until OTP check-in at gate
      if (!isSecReq && !checkedIn && !checkedOut) {
        continue;
      }

      guardTotal += 1;
      if (checkedOut) {
        if (outDateBounds) {
          const outRef = issuedPass?.checkedOutAt || a.updatedAt;
          const outMs = outRef ? new Date(outRef).getTime() : 0;
          if (outMs >= outDateBounds.startMs && outMs <= outDateBounds.endMs) {
            guardOut += 1;
          }
        } else {
          guardOut += 1;
        }
      } else if (checkedIn) guardIn += 1;
      else guardPending += 1;

      if (!a.issuedPassId) {
        const status = SecurityAccessService._deriveReqStatus(a);
        const isSec = SecurityAccessService._isSecurityIssuer(
          a.source?.application || 'SECURITY',
          a.requestedBy?.role || 'SECURITY_GUARD'
        );
        if (status === 'pending' || (status === 'active' && isSec)) openPending += 1;
        if (status === 'inside') insideCount += 1;
        if (status === 'exited') exitedCount += 1;
        if (isSec) securityIssued += 1;
        else residentRwaIssued += 1;

        if (a.visitor?.vehicleNumber && isSec) {
          gateVehiclesTotal += 1;
          if (status === 'exited') gateVehiclesExited += 1;
          else if (status === 'expired') gateVehiclesOverstay += 1;
          else gateVehiclesInside += 1;
        }
      }
    }

    const countedUnissued = allRequests.filter((a) => {
      if (a.issuedPassId) return false;
      const isSec = SecurityAccessService._isSecurityIssuer(
        a.source?.application || 'SECURITY',
        a.requestedBy?.role || 'SECURITY_GUARD'
      );
      const status = SecurityAccessService._deriveReqStatus(a);
      return isSec || status !== 'active';
    }).length;
    const totalPasses = Math.max(0, passes.length - unarrivedPrePassCount) + countedUnissued;

    return {
      totalPasses,
      openPending,
      insideCount,
      exitedCount,
      securityIssued,
      residentRwaIssued,
      gateVehiclesTotal,
      gateVehiclesInside,
      gateVehiclesExited,
      gateVehiclesOverstay,
      guardPending,
      guardIn,
      guardOut,
      guardTotal
    };
  }

  /**
   * Unified newest-first paginated list for Supervisor Visitors/Passes & Gate Vehicles
   */
  static async listUnifiedPasses(query = {}) {
    const { page, limit, skip } = getPaginationParams(query, 10, 100);
    const unified = await SecurityAccessService._loadUnifiedSecurityDocs(query.propertyId);

    const filterKey = String(query.filter || 'all').toLowerCase();
    const hasVehicle = String(query.hasVehicle || '').toLowerCase() === 'true';
    const search = String(query.search || '').trim().toLowerCase();
    const dateBounds = SecurityAccessService._resolveDateBounds(query.date, query.tzOffsetMinutes);

    const filtered = unified.filter((item) => {
      // Unarrived Residence/RWA OTP pre-passes should not show as visited/arrived until OTP check-in at gate
      if (!item.isSecurityIssued && item.normStatus === 'active') {
        return false;
      }
      if (dateBounds) {
        if (item.sortMs < dateBounds.startMs || item.sortMs > dateBounds.endMs) {
          return false;
        }
      }
      if (hasVehicle && !item.vehicleNumber) return false;
      if (search && !item.searchBlob.includes(search)) return false;

      if (hasVehicle) {
        if (filterKey === 'inside') return item.normStatus !== 'exited' && item.normStatus !== 'expired';
        if (filterKey === 'overstay') return item.normStatus === 'expired';
        if (filterKey === 'exited') return item.normStatus === 'exited';
        return true;
      }

      if (filterKey === 'open') return item.normStatus === 'pending' || item.normStatus === 'active';
      if (filterKey === 'inside') return item.normStatus === 'inside';
      if (filterKey === 'exited') return item.normStatus === 'exited';
      if (filterKey === 'security') return item.isSecurityIssued;
      if (filterKey === 'resident_rwa') return !item.isSecurityIssued;
      return true;
    });

    const total = filtered.length;
    const paged = filtered.slice(skip, skip + limit).map((item) => ({
      kind: item.kind,
      pass: item.pass || null,
      request: item.request || null
    }));

    return {
      items: paged,
      pagination: buildPaginationMeta(total, page, limit)
    };
  }
}

module.exports = SecurityAccessService;

