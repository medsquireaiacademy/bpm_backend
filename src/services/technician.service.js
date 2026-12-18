const crypto = require('crypto');
const WorkOrderAssignment = require('../models/WorkOrderAssignment.model');
const WorkOrder = require('../models/WorkOrder.model');
const ServiceRequest = require('../models/ServiceRequest.model');
const GatePass = require('../models/GatePass.model');
const { ASSIGNMENT_STATUS, WORK_ORDER_STATUS, SERVICE_REQUEST_STATUS } = require('../config/constants');
const WorkOrderLifecycleBusinessService = require('../business-services/work-order-lifecycle.business-service');
const AuditService = require('./audit.service');
const OutboxService = require('./outbox.service');
const PushService = require('./push.service');
const SocketService = require('../realtime/socket.service');
const ApiError = require('../utils/ApiError');
const { getPaginationParams, buildPaginationMeta } = require('../utils/pagination');

class TechnicianService {
  /**
   * Build all candidate technician IDs & name matchers from an authenticated SQL/JWT user
   */
  static buildTechnicianIdentity(userOrId) {
    const userObj = typeof userOrId === 'string' ? { userId: userOrId } : (userOrId || {});
    const ids = new Set();
    const addId = (val) => {
      const s = String(val || '').trim();
      if (s) ids.add(s);
    };

    addId(userObj.userId);
    addId(userObj.id);
    if (String(userObj.userId || '').startsWith('staff-')) {
      addId(String(userObj.userId).slice('staff-'.length));
    }
    const emailMatch = String(userObj.email || '').match(/^staff\.([^@]+)@/i);
    if (emailMatch && emailMatch[1]) {
      addId(emailMatch[1]);
      addId(`staff-${emailMatch[1]}`);
    }

    const cleanName = String(userObj.name || '').trim();
    return {
      candidateIds: Array.from(ids),
      cleanName,
    };
  }

  static isOwnedByTechnician(assignment, user) {
    if (!assignment || !user) return false;
    const { candidateIds, cleanName } = this.buildTechnicianIdentity(user);
    if (candidateIds.includes(String(assignment.technicianId || '').trim())) {
      return true;
    }
    if (cleanName && String(assignment.technicianName || '').trim().toLowerCase() === cleanName.toLowerCase()) {
      return true;
    }
    return false;
  }

  /**
   * Find an assignment by publicId, serviceOrderId, or ObjectId and verify ownership
   */
  static async getAssignment(jobId, user) {
    let query = {};
    if (jobId.startsWith('ASG-')) {
      query.publicId = jobId;
    } else if (jobId.startsWith('SO-')) {
      query.serviceOrderId = jobId;
    } else {
      query._id = jobId;
    }

    const assignment = await WorkOrderAssignment.findOne(query)
      .populate('workOrderId')
      .populate('serviceRequestId');

    if (!assignment) {
      throw ApiError.notFound(`Technician job not found: ${jobId}`);
    }

    // Authorization: Must be assigned technician, agency admin, or supervisor
    if (user.role === 'TECHNICIAN' && !this.isOwnedByTechnician(assignment, user)) {
      throw ApiError.forbidden('You are not authorized to view or update this assignment');
    }

    return assignment;
  }

  /**
   * List jobs for a technician
   */
  static async listJobs(userOrId, filters = {}, query = {}) {
    const { page, limit, skip } = getPaginationParams(query);
    const { candidateIds, cleanName } = this.buildTechnicianIdentity(userOrId);
    const orClauses = [];
    if (candidateIds.length > 0) {
      orClauses.push({ technicianId: { $in: candidateIds } });
    }
    if (cleanName) {
      const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      orClauses.push({ technicianName: new RegExp(`^${escaped}$`, 'i') });
    }

    const mongoFilter = orClauses.length > 1
      ? { $or: orClauses }
      : (orClauses[0] || { technicianId: '__none__' });

    if (filters.status) mongoFilter.status = filters.status;

    const [items, total] = await Promise.all([
      WorkOrderAssignment.find(mongoFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('workOrderId')
        .populate('serviceRequestId')
        .lean(),
      WorkOrderAssignment.countDocuments(mongoFilter)
    ]);

    return {
      items,
      pagination: buildPaginationMeta(total, page, limit)
    };
  }

  /**
   * Check in / start assignment
   */
  static async checkIn(jobId, checkInData, user) {
    const assignment = await this.getAssignment(jobId, user);
    WorkOrderLifecycleBusinessService.assertValidAssignmentTransition(
      assignment.status,
      ASSIGNMENT_STATUS.IN_PROGRESS
    );

    const oldStatus = assignment.status;
    assignment.status = ASSIGNMENT_STATUS.IN_PROGRESS;
    assignment.startedAt = assignment.startedAt || new Date();
    assignment.checkIn = {
      at: new Date(),
      latitude: checkInData.latitude,
      longitude: checkInData.longitude,
      evidenceKey: checkInData.evidenceKey
    };

    await assignment.save();

    // Sync parent WorkOrder & ServiceRequest
    await this.syncParentStates(assignment.workOrderId._id || assignment.workOrderId, user.userId);

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'TECHNICIAN_CHECK_IN',
      fromStatus: oldStatus,
      toStatus: assignment.status
    });

    return assignment;
  }

  /**
   * Add a note to the assignment
   */
  static async addNote(jobId, text, user) {
    const assignment = await this.getAssignment(jobId, user);
    const note = {
      noteId: `note_${crypto.randomUUID()}`,
      text,
      createdAt: new Date(),
      createdBy: user.name || user.userId
    };

    assignment.notes.push(note);
    await assignment.save();

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'ADD_TECHNICIAN_NOTE'
    });

    return assignment;
  }

  /**
   * Add photo attachment
   */
  static async addAttachment(jobId, attachmentData, user) {
    const assignment = await this.getAssignment(jobId, user);
    const photo = {
      attachmentId: `att_${crypto.randomUUID()}`,
      url: attachmentData.url,
      caption: attachmentData.caption,
      createdAt: new Date()
    };

    if (attachmentData.type === 'before') {
      assignment.beforePhotos.push(photo);
    } else {
      assignment.afterPhotos.push(photo);
    }

    await assignment.save();

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'ADD_PHOTO_ATTACHMENT',
      metadata: { type: attachmentData.type }
    });

    return assignment;
  }

  /**
   * Put assignment on hold
   */
  static async hold(jobId, holdData, user) {
    const assignment = await this.getAssignment(jobId, user);
    WorkOrderLifecycleBusinessService.assertValidAssignmentTransition(
      assignment.status,
      ASSIGNMENT_STATUS.ON_HOLD
    );

    const oldStatus = assignment.status;
    assignment.status = ASSIGNMENT_STATUS.ON_HOLD;
    assignment.hold = {
      reason: holdData.reason,
      createdAt: new Date(),
      createdBy: user.userId
    };

    if (holdData.materialRequests && holdData.materialRequests.length > 0) {
      assignment.materialRequests = holdData.materialRequests.map((m, idx) => ({
        itemId: m.itemId || `mat_${idx + 1}`,
        name: m.name,
        quantity: m.quantity || 1,
        status: 'PENDING'
      }));
    }

    await assignment.save();
    await this.syncParentStates(assignment.workOrderId._id || assignment.workOrderId, user.userId);

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'TECHNICIAN_HOLD',
      fromStatus: oldStatus,
      toStatus: assignment.status,
      reason: holdData.reason
    });

    return assignment;
  }

  /**
   * Resume assignment from hold
   */
  static async resume(jobId, user) {
    const assignment = await this.getAssignment(jobId, user);
    WorkOrderLifecycleBusinessService.assertValidAssignmentTransition(
      assignment.status,
      ASSIGNMENT_STATUS.IN_PROGRESS
    );

    const oldStatus = assignment.status;
    assignment.status = ASSIGNMENT_STATUS.IN_PROGRESS;
    assignment.hold = undefined;

    await assignment.save();
    await this.syncParentStates(assignment.workOrderId._id || assignment.workOrderId, user.userId);

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'TECHNICIAN_RESUME',
      fromStatus: oldStatus,
      toStatus: assignment.status
    });

    return assignment;
  }

  /**
   * Complete assignment
   */
  static async complete(jobId, completeData = {}, user) {
    const assignment = await this.getAssignment(jobId, user);
    WorkOrderLifecycleBusinessService.assertValidAssignmentTransition(
      assignment.status,
      ASSIGNMENT_STATUS.COMPLETED
    );

    const oldStatus = assignment.status;
    assignment.status = ASSIGNMENT_STATUS.COMPLETED;
    assignment.completedAt = new Date();

    if (completeData.completionNote) {
      assignment.notes.push({
        noteId: `note_${crypto.randomUUID()}`,
        text: `Completion Note: ${completeData.completionNote}`,
        createdAt: new Date(),
        createdBy: user.name || user.userId
      });
    }

    if (completeData.afterPhotos && completeData.afterPhotos.length > 0) {
      for (const p of completeData.afterPhotos) {
        assignment.afterPhotos.push({
          attachmentId: `att_${crypto.randomUUID()}`,
          url: p.url,
          caption: p.caption,
          createdAt: new Date()
        });
      }
    }

    await assignment.save();
    await this.syncParentStates(assignment.workOrderId._id || assignment.workOrderId, user.userId);

    await AuditService.log({
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      actorId: user.userId,
      action: 'TECHNICIAN_COMPLETE',
      fromStatus: oldStatus,
      toStatus: assignment.status
    });

    await OutboxService.publish({
      eventType: 'technician-job.status-changed',
      aggregateType: 'WorkOrderAssignment',
      aggregateId: assignment.publicId,
      payload: { publicId: assignment.publicId, status: assignment.status },
      destination: 'AGENCY'
    });

    return assignment;
  }

  /**
   * Helper to recalculate parent WorkOrder and ServiceRequest statuses based on assignments
   */
  static async syncParentStates(workOrderId, actorId) {
    const assignments = await WorkOrderAssignment.find({ workOrderId });
    const aggregateStatus = WorkOrderLifecycleBusinessService.computeAggregateStatus(assignments);

    const workOrder = await WorkOrder.findById(workOrderId);
    if (!workOrder) return;

    if (workOrder.status !== aggregateStatus) {
      workOrder.status = aggregateStatus;
      await workOrder.save();

      // If workOrder resolved, update parent ServiceRequest
      if (aggregateStatus === WORK_ORDER_STATUS.CLOSED) {
        const sr = await ServiceRequest.findById(workOrder.serviceRequestId);
        if (sr && sr.status !== SERVICE_REQUEST_STATUS.CLOSED) {
          sr.status = SERVICE_REQUEST_STATUS.CLOSED;
          await sr.save();
        }
      } else if (aggregateStatus === WORK_ORDER_STATUS.RESOLVED) {
        const sr = await ServiceRequest.findById(workOrder.serviceRequestId);
        if (sr && sr.status !== SERVICE_REQUEST_STATUS.RESOLVED) {
          sr.status = SERVICE_REQUEST_STATUS.RESOLVED;
          sr.history.push({
            action: 'AUTO_RESOLVED',
            toStatus: SERVICE_REQUEST_STATUS.RESOLVED,
            performedBy: actorId,
            reason: 'All technician assignments have completed successfully.'
          });
          await sr.save();
          this.syncLinkedSqlTicket(sr, 'Completed', actorId, 'All technician assignments completed.').catch(() => {});
          this.notifyResidentServiceUpdate(
            sr,
            'Work Completed — Confirm Done',
            `Technician completed your service request ${sr.publicId}. Please confirm if the work is done.`,
            'SERVICE_COMPLETED'
          );
        }
      } else if (aggregateStatus === WORK_ORDER_STATUS.IN_PROGRESS) {
        const sr = await ServiceRequest.findById(workOrder.serviceRequestId);
        if (sr && [SERVICE_REQUEST_STATUS.ASSIGNED, SERVICE_REQUEST_STATUS.ON_HOLD, SERVICE_REQUEST_STATUS.APPROVED, SERVICE_REQUEST_STATUS.PENDING].includes(sr.status)) {
          sr.status = SERVICE_REQUEST_STATUS.IN_PROGRESS;
          sr.holdReason = '';
          await sr.save();
          this.syncLinkedSqlTicket(sr, 'In Progress', actorId).catch(() => {});
          this.notifyResidentServiceUpdate(
            sr,
            'Technician Started Work',
            `Technician has checked in on your service request ${sr.publicId}.`,
            'SERVICE_IN_PROGRESS'
          );
        }
      } else if (aggregateStatus === WORK_ORDER_STATUS.ON_HOLD) {
        const sr = await ServiceRequest.findById(workOrder.serviceRequestId);
        if (sr && sr.status !== SERVICE_REQUEST_STATUS.ON_HOLD && sr.status !== SERVICE_REQUEST_STATUS.CLOSED) {
          sr.status = SERVICE_REQUEST_STATUS.ON_HOLD;
          await sr.save();
          this.syncLinkedSqlTicket(sr, 'On Hold', actorId).catch(() => {});
          this.notifyResidentServiceUpdate(
            sr,
            'Service Request On Hold',
            `Your service request ${sr.publicId} was placed on hold.`,
            'SERVICE_ON_HOLD'
          );
        }
      }
    }
  }

  static notifyResidentServiceUpdate(sr, title, body, type) {
    if (!sr) return;
    const propertyId = String(sr.property?.propertyId || '').trim();
    const householdId = String(sr.property?.householdId || '').trim();
    const flatNumber = String(sr.property?.flatNumber || '').trim();
    const userId = String(sr.requester?.userId || '').trim();
    const notifPayload = {
      id: `sr-${sr.publicId}-${Date.now()}`,
      type,
      category: 'Services',
      title,
      message: body,
      body,
      route: '/services',
      url: '/services',
      relatedId: sr.publicId,
      isGatePassRing: false
    };
    SocketService.emitResidentNotification({
      propertyId,
      householdId,
      flatNumber,
      userId,
      payload: notifPayload
    });
    PushService.notifyResidentEvent({
      propertyId,
      householdId,
      flatNumber,
      userId,
      title,
      body,
      type,
      event: 'notification:new',
      route: '/services',
      url: '/services',
      tag: `bee-sr-${sr.publicId}`,
      category: 'Services',
      data: { relatedId: sr.publicId }
    }).catch(() => {});
  }

  static async syncLinkedSqlTicket(serviceRequest, sqlStatus, actorName, note) {
    const caseKey = String(serviceRequest?.caseOrderId || '').trim();
    if (!caseKey || !/^(CO-|MNT-|maint-|\d+$)/i.test(caseKey)) return;
    const webApiBase = (process.env.WEB_API_BASE || 'http://localhost:5286').replace(/\/+$/, '');
    await fetch(`${webApiBase}/api/Maintenance/${encodeURIComponent(caseKey)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: sqlStatus }),
      signal: AbortSignal.timeout(3000)
    });
    if (note) {
      await fetch(`${webApiBase}/api/Maintenance/${encodeURIComponent(caseKey)}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminName: actorName || 'Technician',
          message: note,
          status: sqlStatus
        }),
        signal: AbortSignal.timeout(3000)
      }).catch(() => {});
    }
  }

  /**
   * Sync status updates made on SQL /api/Maintenance tickets into linked Mongo ServiceRequest + WorkOrderAssignments
   */
  static async syncExternalTicketStatus({ caseOrderId, ticketNumber, status, note } = {}, user = {}) {
    const keys = [caseOrderId, ticketNumber].map((k) => String(k || '').trim()).filter(Boolean);
    if (keys.length === 0) return { synced: false };

    const sr = await ServiceRequest.findOne({
      $or: [
        { caseOrderId: { $in: keys } },
        { publicId: { $in: keys } }
      ]
    });
    if (!sr) return { synced: false };

    const normalized = String(status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    const srTarget =
      normalized === 'COMPLETED' || normalized === 'RESOLVED'
        ? SERVICE_REQUEST_STATUS.RESOLVED
        : normalized === 'IN_PROGRESS'
          ? SERVICE_REQUEST_STATUS.IN_PROGRESS
          : normalized === 'ON_HOLD' || normalized === 'HOLD'
            ? SERVICE_REQUEST_STATUS.ON_HOLD
            : normalized === 'CLOSED'
              ? SERVICE_REQUEST_STATUS.CLOSED
              : SERVICE_REQUEST_STATUS.ASSIGNED;

    const asgTarget =
      srTarget === SERVICE_REQUEST_STATUS.RESOLVED
        ? ASSIGNMENT_STATUS.COMPLETED
        : srTarget === SERVICE_REQUEST_STATUS.CLOSED
          ? ASSIGNMENT_STATUS.CLOSED
          : srTarget === SERVICE_REQUEST_STATUS.IN_PROGRESS
            ? ASSIGNMENT_STATUS.IN_PROGRESS
            : srTarget === SERVICE_REQUEST_STATUS.ON_HOLD
              ? ASSIGNMENT_STATUS.ON_HOLD
              : ASSIGNMENT_STATUS.ASSIGNED;

    const oldStatus = sr.status;
    sr.status = srTarget;
    if (srTarget !== SERVICE_REQUEST_STATUS.ON_HOLD) sr.holdReason = '';
    sr.history.push({
      action: 'TECHNICIAN_STATUS_SYNC',
      fromStatus: oldStatus,
      toStatus: srTarget,
      performedBy: String(user.userId || user.name || 'TECHNICIAN'),
      reason: (note && String(note).trim()) || `Synced status to ${srTarget}`,
      timestamp: new Date()
    });
    await sr.save();

    const woTarget =
      srTarget === SERVICE_REQUEST_STATUS.RESOLVED
        ? WORK_ORDER_STATUS.RESOLVED
        : srTarget === SERVICE_REQUEST_STATUS.CLOSED
          ? WORK_ORDER_STATUS.CLOSED
          : srTarget === SERVICE_REQUEST_STATUS.IN_PROGRESS
            ? WORK_ORDER_STATUS.IN_PROGRESS
            : srTarget === SERVICE_REQUEST_STATUS.ON_HOLD
              ? WORK_ORDER_STATUS.ON_HOLD
              : WORK_ORDER_STATUS.ASSIGNED;

    await WorkOrder.updateMany({ serviceRequestId: sr._id }, { $set: { status: woTarget } });
    const assignments = await WorkOrderAssignment.find({ serviceRequestId: sr._id });
    for (const asg of assignments) {
      asg.status = asgTarget;
      if (asgTarget === ASSIGNMENT_STATUS.COMPLETED && !asg.completedAt) {
        asg.completedAt = new Date();
      }
      await asg.save();
    }

    return { synced: true, publicId: sr.publicId, status: sr.status };
  }

  /**
   * Get safe gate pass details for technician job
   */
  static async getGatePass(jobId, user) {
    const assignment = await this.getAssignment(jobId, user);
    const pass = await GatePass.findOne({ linkedAssignmentId: assignment._id }).lean();
    if (!pass) {
      throw ApiError.notFound('No gate pass linked to this assignment');
    }

    // Do not leak secret hashes
    delete pass.tokenHash;
    delete pass.otpHash;
    return pass;
  }
}

module.exports = TechnicianService;

