const mongoose = require('mongoose');
const ServiceRequest = require('../models/ServiceRequest.model');
const WorkOrder = require('../models/WorkOrder.model');
const WorkOrderAssignment = require('../models/WorkOrderAssignment.model');
const {
  SERVICE_REQUEST_STATUS,
  WORK_ORDER_STATUS,
  ASSIGNMENT_STATUS,
  PRIORITY,
  SOURCES,
  normalizeRole,
  ROLES
} = require('../config/constants');
const ApprovalPolicyBusinessService = require('../business-services/approval-policy.business-service');
const WorkOrderLifecycleBusinessService = require('../business-services/work-order-lifecycle.business-service');
const AgencyRoutingBusinessService = require('../business-services/agency-routing.business-service');
const WorkOrderService = require('./work-order.service');
const AuditService = require('./audit.service');
const OutboxService = require('./outbox.service');
const ApiError = require('../utils/ApiError');
const { getPaginationParams, buildPaginationMeta } = require('../utils/pagination');
const {
  parseOrderId,
  buildCaseOrderId,
  resolveSourceCode,
  formatSerial5,
} = require('../utils/orderId');

class ServiceRequestService {
  /**
   * Helper to generate human-readable Public ID: SR-YYYY-XXXX
   */
  static async generatePublicId() {
    const year = new Date().getFullYear();
    const latest = await ServiceRequest.findOne().sort({ createdAt: -1 }).select('publicId').lean();
    let nextSeq = 1;
    if (latest && latest.publicId) {
      const parts = latest.publicId.split('-');
      const lastNum = parseInt(parts[parts.length - 1], 10);
      if (!isNaN(lastNum)) nextSeq = lastNum + 1;
    }
    let candidate = `SR-${year}-${String(nextSeq).padStart(5, '0')}`;
    while (await ServiceRequest.exists({ publicId: candidate })) {
      nextSeq++;
      candidate = `SR-${year}-${String(nextSeq).padStart(5, '0')}`;
    }
    return candidate;
  }

  /**
   * Helper to generate sequential Case Order ID: CO-{YY}-{O|R}{NNNNN}
   */
  static async generateCaseOrderId(sourceCode = 'O') {
    const yy = String(new Date().getFullYear()).slice(-2);
    const code = String(sourceCode || 'O').toUpperCase() === 'R' ? 'R' : 'O';
    const recent = await ServiceRequest.find({ caseOrderId: /^CO-\d{2}-[OR]\d{5}/i })
      .sort({ createdAt: -1 })
      .limit(50)
      .select('caseOrderId')
      .lean();
    let maxSeq = await ServiceRequest.countDocuments();
    for (const item of recent) {
      const m = String(item.caseOrderId || '').match(/^CO-\d{2}-[OR](\d{5})$/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!Number.isNaN(n) && n > maxSeq) maxSeq = n;
      }
    }
    let nextSeq = (maxSeq + 1) % 100000 || 1;
    let candidate = `CO-${yy}-${code}${formatSerial5(nextSeq)}`;
    while (await ServiceRequest.exists({ caseOrderId: candidate })) {
      nextSeq = (nextSeq + 1) % 100000 || 1;
      candidate = `CO-${yy}-${code}${formatSerial5(nextSeq)}`;
    }
    return candidate;
  }

  /**
   * Normalize priority string
   */
  static normalizePriority(priority) {
    if (!priority) return PRIORITY.NORMAL;
    const p = String(priority).toUpperCase();
    if (p.includes('URGENT')) return PRIORITY.URGENT;
    if (p.includes('HIGH')) return PRIORITY.HIGH;
    if (p.includes('LOW')) return PRIORITY.LOW;
    return PRIORITY.NORMAL;
  }

  /**
   * Ingest a service request from Residence App
   */
  static async createFromResidence(payload, actor = {}) {
    const existing = await ServiceRequest.findOne({
      'source.application': SOURCES.RESIDENCE,
      'source.sourceRequestId': payload.sourceRequestId
    });
    if (existing) {
      return existing;
    }

    const publicId = await this.generatePublicId();
    const caseOrderId = await this.generateCaseOrderId('O');
    const priority = this.normalizePriority(payload.urgency || payload.priority);
    const propertyId = payload.location?.propertyId || payload.location?.apartmentId || 'PROP-RESIDENCE-01';

    const approvalPolicy = ApprovalPolicyBusinessService.evaluateServiceRequestApproval({
      source: SOURCES.RESIDENCE,
      complaintScope: payload.complaintScope,
      requiresApproval: payload.requiresApproval,
      priority
    });

    const isCommonArea = approvalPolicy.required || String(payload.complaintScope || '').toLowerCase().includes('common');
    const resTower = String(payload.location?.tower || payload.location?.towerName || '').trim();
    const resCommonType = isCommonArea
      ? (String(payload.commonAreaType || payload.location?.commonAreaType || '').toUpperCase() === 'OUTSIDE'
          ? 'OUTSIDE'
          : String(payload.commonAreaType || payload.location?.commonAreaType || '').toUpperCase() === 'APARTMENT'
            ? 'APARTMENT'
            : (resTower ? 'APARTMENT' : 'OUTSIDE'))
      : '';
    const initialStatus = approvalPolicy.required
      ? SERVICE_REQUEST_STATUS.PENDING_APPROVAL
      : SERVICE_REQUEST_STATUS.PENDING;

    const assignedAgency = await AgencyRoutingBusinessService.resolveAgencyForRequest({
      category: payload.category,
      propertyId,
      apartmentName: resCommonType === 'OUTSIDE' ? '' : (payload.location?.apartmentName || '')
    });

    const serviceRequest = await ServiceRequest.create({
      publicId,
      caseOrderId,
      source: {
        application: SOURCES.RESIDENCE,
        sourceRequestId: payload.sourceRequestId,
        sourceStatus: approvalPolicy.required ? 'Pending Approval' : 'Pending',
        sourceCreatedAt: new Date()
      },
      property: {
        propertyId,
        householdId: payload.householdId,
        apartmentName: resCommonType === 'OUTSIDE' ? 'Outside Area' : (payload.location?.apartmentName || ''),
        tower: resCommonType === 'OUTSIDE' ? '' : resTower,
        floor: String(payload.location?.floor || ''),
        flatNumber: isCommonArea ? '' : String(payload.location?.flatNumber || ''),
        placeName: payload.location?.placeName || '',
        complaintScope: isCommonArea ? 'Common Area' : (payload.complaintScope || 'INDIVIDUAL_UNIT')
      },
      metadata: {
        ...(resCommonType ? { commonAreaType: resCommonType } : {}),
        location: payload.location?.placeName || ''
      },
      requester: {
        userId: payload.requesterId,
        name: payload.requesterName || actor.name || 'Resident',
        phone: payload.requesterPhone || actor.phone || '',
        role: 'RESIDENT'
      },
      classification: {
        category: payload.category,
        serviceType: payload.serviceType || payload.category
      },
      assignedAgency: assignedAgency || undefined,
      title: payload.title,
      description: payload.description,
      priority,
      status: initialStatus,
      approval: approvalPolicy,
      preferredSchedule: {
        date: payload.preferredDate,
        timeSlot: payload.preferredTimeSlot
      },
      attachments: (payload.attachments || []).map((att, idx) => ({
        attachmentId: att.id || `att_${idx}`,
        kind: att.kind || 'ISSUE',
        url: att.url,
        fileName: att.fileName
      })),
      history: [
        {
          action: 'CREATED_FROM_RESIDENCE',
          toStatus: initialStatus,
          performedBy: actor.userId || payload.requesterId,
          reason: approvalPolicy.required
            ? 'Submitted to RWA for common-area approval'
            : assignedAgency?.agencyName
              ? `Routed to ${assignedAgency.agencyName} (${payload.category})`
              : 'Submitted to estate desk',
          timestamp: new Date()
        }
      ]
    });

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      propertyId,
      actorId: actor.userId || payload.requesterId,
      action: 'CREATE_RESIDENCE_REQUEST',
      toStatus: serviceRequest.status
    });

    await OutboxService.publish({
      eventType: approvalPolicy.required ? 'service-request.pending-rwa-approval' : 'service-request.created',
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      payload: {
        publicId: serviceRequest.publicId,
        source: serviceRequest.source,
        status: serviceRequest.status,
        complaintScope: serviceRequest.property.complaintScope,
        category: serviceRequest.classification?.category,
        assignedAgency: serviceRequest.assignedAgency,
        title: serviceRequest.title
      },
      destination: approvalPolicy.required ? 'RWA' : 'AGENCY'
    });

    return serviceRequest;
  }

  /**
   * Ingest a complaint from RWA App
   */
  static async createFromRwa(payload, actor = {}) {
    const existing = await ServiceRequest.findOne({
      'source.application': SOURCES.RWA,
      'source.sourceRequestId': payload.sourceRequestId
    });
    if (existing) {
      return existing;
    }

    const publicId = await this.generatePublicId();
    const caseOrderId = await this.generateCaseOrderId('R');
    const priority = this.normalizePriority(payload.priority);
    const propertyId = payload.propertyId || payload.apartmentId || 'PROP-RWA-01';

    const initialStatus = SERVICE_REQUEST_STATUS.APPROVED;
    const approvalData = {
      required: false,
      status: 'APPROVED',
      approvedBy: payload.submittedById || actor.userId || 'RWA-USER',
      approvedAt: new Date(),
      reason: 'Directly approved upon RWA member submission'
    };

    const assignedAgency = await AgencyRoutingBusinessService.resolveAgencyForRequest({
      category: payload.category,
      propertyId,
      apartmentName: payload.apartmentName || ''
    });

    const serviceRequest = await ServiceRequest.create({
      publicId,
      caseOrderId,
      source: {
        application: SOURCES.RWA,
        sourceRequestId: payload.sourceRequestId,
        sourceStatus: 'Approved',
        sourceCreatedAt: new Date()
      },
      property: {
        propertyId,
        apartmentName: payload.apartmentName || '',
        tower: payload.location?.towerName || payload.location?.towerId || '',
        floor: String(payload.location?.floor || ''),
        placeName: payload.location?.placeName || '',
        asset: payload.location?.asset || '',
        complaintScope: payload.complaintScope || 'Common Area'
      },
      requester: {
        userId: payload.submittedById || actor.userId || 'RWA-USER',
        role: payload.submittedByRole || 'RWA_MEMBER'
      },
      classification: {
        category: payload.category,
        issueType: payload.issueType
      },
      assignedAgency: assignedAgency || undefined,
      title: payload.title,
      description: payload.description,
      priority,
      status: initialStatus,
      approval: approvalData,
      attachments: (payload.attachments || []).map((att, idx) => ({
        attachmentId: att.id || `att_${idx}`,
        url: att.url || att.photoUrl,
        fileName: att.fileName
      })),
      history: [
        {
          action: 'CREATED_FROM_RWA',
          toStatus: initialStatus,
          performedBy: actor.userId || payload.submittedById || 'RWA',
          reason: 'Directly approved & moved to Agency by RWA member',
          timestamp: new Date()
        }
      ]
    });

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      propertyId,
      actorId: actor.userId || payload.submittedById || 'RWA',
      action: 'CREATE_RWA_COMPLAINT',
      toStatus: initialStatus
    });

    await OutboxService.publish({
      eventType: 'service-request.approved',
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      payload: {
        publicId: serviceRequest.publicId,
        source: serviceRequest.source,
        status: serviceRequest.status,
        requiresApproval: false
      },
      destination: 'AGENCY'
    });

    return serviceRequest;
  }

  /**
   * Find request by source application and sourceRequestId
   */
  static async getBySourceId(application, sourceRequestId) {
    const request = await ServiceRequest.findOne({
      'source.application': application,
      'source.sourceRequestId': sourceRequestId
    }).populate('workOrderIds');

    if (!request) {
      throw ApiError.notFound(`Service request not found for source ${application}: ${sourceRequestId}`);
    }
    return request;
  }

  /**
   * Normalize status string (accepts both UI labels and backend enum values)
   */
  static normalizeStatusInput(status) {
    const raw = String(status || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
    if (!raw || raw === 'PENDING' || raw === 'RECEIVED' || raw === 'RECEIVED_REQUEST' || raw === 'OPEN') {
      return SERVICE_REQUEST_STATUS.PENDING;
    }
    if (raw === 'PENDING_APPROVAL') return SERVICE_REQUEST_STATUS.PENDING_APPROVAL;
    if (raw === 'APPROVED') return SERVICE_REQUEST_STATUS.APPROVED;
    if (raw === 'ASSIGNED' || raw === 'DISPATCHED') return SERVICE_REQUEST_STATUS.ASSIGNED;
    if (raw === 'IN_PROGRESS' || raw === 'WORKING' || raw === 'WORK_PROGRESS_STATE') {
      return SERVICE_REQUEST_STATUS.IN_PROGRESS;
    }
    if (raw === 'HOLD' || raw === 'ON_HOLD') return SERVICE_REQUEST_STATUS.ON_HOLD;
    if (raw === 'RESOLVED' || raw === 'COMPLETED') return SERVICE_REQUEST_STATUS.RESOLVED;
    if (raw === 'CLOSED') return SERVICE_REQUEST_STATUS.CLOSED;
    if (raw === 'REJECTED') return SERVICE_REQUEST_STATUS.REJECTED;
    if (raw === 'CANCELLED') return SERVICE_REQUEST_STATUS.CANCELLED;
    return null;
  }

  /**
   * Sync WorkOrder & WorkOrderAssignment docs for a ServiceRequest
   */
  static async syncAssignments(request, assignmentsInput = [], user = {}, targetDateStr = '', options = {}) {
    const cleaned = (Array.isArray(assignmentsInput) ? assignmentsInput : [])
      .filter((a) => a && (a.technicianId || a.name || a.technicianName));
    if (cleaned.length === 0 && !options.ensureWorkOrder) return;

    let workOrder = null;
    if (!options.createNewWorkOrder && Array.isArray(request.workOrderIds) && request.workOrderIds.length > 0) {
      const firstRef = request.workOrderIds[0];
      const woId = firstRef?._id || firstRef;
      workOrder = await WorkOrder.findById(woId);
    }

    const fallbackCaseId = buildCaseOrderId(request.caseOrderId || request.publicId, {
      sourceApp: request.source?.application,
      raisedBy: request.metadata?.raisedBy || request.requester?.role,
      complaintScope: request.property?.complaintScope,
      apartment: request.property?.apartmentName,
      createdAt: request.createdAt,
    });
    const resolvedCaseId = request.caseOrderId || fallbackCaseId;

    if (!workOrder) {
      const woPublicId = await WorkOrderService.generateWorkOrderPublicId(resolvedCaseId, {
        sourceApp: request.source?.application,
        raisedBy: request.metadata?.raisedBy || request.requester?.role,
        complaintScope: request.property?.complaintScope,
        apartment: request.property?.apartmentName,
        createdAt: request.createdAt,
      });
      workOrder = await WorkOrder.create({
        publicId: woPublicId,
        serviceRequestId: request._id,
        caseOrderId: resolvedCaseId,
        title: request.title,
        instructions: cleaned[0]?.instructions || request.description,
        agencyId: request.assignedAgency?.agencyId || 'AGENCY-01',
        propertyId: request.property?.propertyId || 'PROP-01',
        status: cleaned.length > 0 ? WORK_ORDER_STATUS.ASSIGNED : WORK_ORDER_STATUS.OPEN,
        priority: request.priority,
        targetDate: targetDateStr ? new Date(targetDateStr) : undefined,
        createdBy: user.userId || 'SYSTEM'
      });
      request.workOrderIds = [...(request.workOrderIds || []).map((w) => w?._id || w), workOrder._id];
    } else if (cleaned.length === 0) {
      return;
    }

    await WorkOrderAssignment.deleteMany({ workOrderId: workOrder._id });
    const newAssignmentIds = [];
    for (let i = 0; i < cleaned.length; i++) {
      const slot = cleaned[i];
      const { publicId: asgPublicId, serviceOrderId } = await WorkOrderService.generateAssignmentIds(workOrder.publicId, i);
      const targetVal = slot.targetDate || targetDateStr;
      const assignment = await WorkOrderAssignment.create({
        publicId: asgPublicId,
        serviceOrderId,
        workOrderId: workOrder._id,
        serviceRequestId: request._id,
        technicianId: String(slot.technicianId || `TECH-00${i + 1}`),
        technicianName: slot.technicianName || slot.name || `Technician ${i + 1}`,
        role: slot.role || `Technician ${i + 1}`,
        skillSnapshot: slot.skill || slot.skillSnapshot || 'Field Technician',
        instructions: slot.instructions || request.description,
        status: ASSIGNMENT_STATUS.ASSIGNED,
        targetDate: targetVal ? new Date(targetVal) : undefined
      });
      newAssignmentIds.push(assignment._id);
    }

    workOrder.assignmentIds = newAssignmentIds;
    workOrder.updatedBy = user.userId || 'SYSTEM';
    if (cleaned.length > 0 && workOrder.status === WORK_ORDER_STATUS.OPEN) {
      workOrder.status = WORK_ORDER_STATUS.ASSIGNED;
    }
    if (targetDateStr) workOrder.targetDate = new Date(targetDateStr);
    await workOrder.save();
  }

  /**
   * Create a service request directly from Agency or Admin Portal
   */
  static async createFromAgencyOrAdmin(payload, user = {}) {
    const publicId = await this.generatePublicId();
    const priority = this.normalizePriority(payload.priority);
    const propertyId = String(payload.propertyId || 'PROP-01');
    const apartmentName = payload.apartmentName || payload.apartment || '';
    const isCommonArea =
      apartmentName === 'Common Area' ||
      apartmentName === 'Outside Area' ||
      String(payload.complaintScope || '').toLowerCase().includes('common');

    const rawCommonType = String(payload.commonAreaType || payload.metadata?.commonAreaType || '').trim().toUpperCase();
    const resolvedCommonAreaType = isCommonArea
      ? (rawCommonType === 'APARTMENT'
          ? 'APARTMENT'
          : rawCommonType === 'OUTSIDE' || apartmentName === 'Common Area' || apartmentName === 'Outside Area'
            ? 'OUTSIDE'
            : (apartmentName && payload.tower ? 'APARTMENT' : 'OUTSIDE'))
      : '';
    const isOutsideCommonArea = resolvedCommonAreaType === 'OUTSIDE';

    const title = String(payload.title || payload.caseTitle || payload.serviceType || payload.category || 'Service Request').trim();
    const category = String(payload.category || payload.services?.[0] || 'Maintenance').trim();
    const serviceType = String(payload.serviceType || (Array.isArray(payload.services) && payload.services.length > 0 ? payload.services.join(', ') : category)).trim();

    let assignedAgency = null;
    if (user?.email || user?.phone) {
      const matched = await AgencyRoutingBusinessService.findAgencyForUser({
        email: user.email,
        phone: user.phone
      });
      if (matched) {
        assignedAgency = {
          agencyId: String(matched.id || matched.agencyCode || ''),
          agencyName: matched.name || '',
          agencyEmail: matched.email || '',
          agencyPhone: matched.phone || '',
          matchedCategory: category,
          routingReason: 'Created in Agency Portal',
          routedAt: new Date()
        };
      }
    }
    if (!assignedAgency && apartmentName) {
      assignedAgency = await AgencyRoutingBusinessService.resolveAgencyForRequest({
        category,
        propertyId,
        apartmentName
      });
    }

    const raisedByRaw = String(payload.raisedBy || 'Agency').trim();
    const sourceApp = raisedByRaw.toUpperCase() === 'RWA'
      ? SOURCES.RWA
      : raisedByRaw.toUpperCase() === 'RESIDENCE'
        ? SOURCES.RESIDENCE
        : SOURCES.AGENCY;

    const validAssignments = Array.isArray(payload.assignments)
      ? payload.assignments.filter((a) => a && a.technicianId)
      : [];
    if (validAssignments.length === 0 && payload.technicianId && payload.technicianId !== 'Unassigned') {
      validAssignments.push({
        technicianId: String(payload.technicianId),
        technicianName: payload.technicianName || 'Assigned Technician',
        role: '1st Technician',
        targetDate: payload.targetDate || ''
      });
    }

    const initialStatus = validAssignments.length > 0
      ? SERVICE_REQUEST_STATUS.ASSIGNED
      : SERVICE_REQUEST_STATUS.PENDING;

    const sourceCode = resolveSourceCode({
      raisedBy: raisedByRaw,
      sourceApp,
      isCommonArea,
      complaintScope: payload.complaintScope,
      apartment: apartmentName,
    });
    const rawIncomingCaseId = String(payload.caseOrderId || '').trim();
    const caseOrderId =
      parseOrderId(rawIncomingCaseId)?.type === 'CO' || /^(MNT-|maint-)/i.test(rawIncomingCaseId)
        ? rawIncomingCaseId
        : await this.generateCaseOrderId(sourceCode);

    const serviceRequest = await ServiceRequest.create({
      publicId,
      caseOrderId,
      source: {
        application: sourceApp,
        sourceRequestId: `${sourceApp}-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
        sourceStatus: initialStatus,
        sourceCreatedAt: new Date()
      },
      property: {
        propertyId,
        apartmentName: isOutsideCommonArea ? 'Outside Area' : (apartmentName || 'Managed Property'),
        tower: isOutsideCommonArea ? '' : String(payload.tower || '').trim(),
        floor: '',
        flatNumber: isCommonArea ? '' : String(payload.flatNumber || payload.flatNo || ''),
        placeName: isCommonArea ? String(payload.location || payload.placeName || '') : String(payload.placeName || payload.specificLocation || ''),
        complaintScope: isCommonArea ? 'Common Area' : 'INDIVIDUAL_UNIT'
      },
      requester: {
        userId: String(user.userId || 'AGENCY-PORTAL'),
        name: payload.residentName || payload.resident || (raisedByRaw === 'RWA' ? 'RWA Management' : 'Resident'),
        phone: payload.residentPhone || '',
        role: raisedByRaw
      },
      classification: {
        category,
        serviceType,
        services: Array.isArray(payload.services) && payload.services.length > 0 ? payload.services : [serviceType]
      },
      assignedAgency: assignedAgency || undefined,
      title,
      description: String(payload.description || '').trim(),
      priority,
      status: initialStatus,
      targetDate: payload.targetDate || '',
      approval: {
        required: false,
        status: 'APPROVED',
        approvedBy: String(user.userId || 'AGENCY-PORTAL'),
        approvedAt: new Date(),
        reason: 'Created via Agency/Admin Portal'
      },
      images: Array.isArray(payload.images) ? payload.images : [],
      materials: Array.isArray(payload.materials) ? payload.materials : [],
      metadata: {
        raisedBy: raisedByRaw,
        commonAreaType: resolvedCommonAreaType,
        location: payload.location || payload.placeName || '',
        specificLocation: payload.specificLocation || '',
        securityPassType: payload.securityPassType || '',
        dailyWorkFrequency: payload.dailyWorkFrequency || '',
        hasAudioVoiceNote: Boolean(payload.hasAudioVoiceNote),
        audio: payload.audio || null,
        reportedDate: new Date().toISOString().split('T')[0],
        ...(payload.metadata || {})
      },
      history: [
        {
          action: 'CREATED',
          toStatus: initialStatus,
          performedBy: String(user.userId || 'AGENCY-PORTAL'),
          reason: `Case order ${caseOrderId} created (${sourceApp})`,
          timestamp: new Date()
        }
      ]
    });

    await this.syncAssignments(serviceRequest, validAssignments, user, payload.targetDate || '', {
      ensureWorkOrder: true,
    });
    await serviceRequest.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      propertyId,
      actorId: String(user.userId || 'AGENCY-PORTAL'),
      action: 'CREATE_SERVICE_REQUEST',
      toStatus: serviceRequest.status
    });

    await OutboxService.publish({
      eventType: 'service-request.created',
      aggregateType: 'ServiceRequest',
      aggregateId: serviceRequest.publicId,
      payload: {
        publicId: serviceRequest.publicId,
        caseOrderId,
        status: serviceRequest.status,
        category,
        title
      },
      destination: 'AGENCY'
    });

    return this.getById(serviceRequest.publicId);
  }

  /**
   * Update a service request and optional technician assignments
   */
  static async update(id, payload = {}, user = {}) {
    const request = await this.getById(id);
    const oldStatus = request.status;

    if (payload.title || payload.caseTitle) {
      request.title = String(payload.caseTitle || payload.title).trim();
    }
    if (payload.description !== undefined) {
      request.description = String(payload.description).trim();
    }
    if (payload.priority) {
      request.priority = this.normalizePriority(payload.priority);
    }
    if (payload.category || payload.serviceType || payload.services) {
      request.classification = {
        ...(request.classification || {}),
        ...(payload.category ? { category: payload.category } : {}),
        ...(payload.serviceType ? { serviceType: payload.serviceType } : {}),
        ...(Array.isArray(payload.services) ? { services: payload.services } : {})
      };
    }
    if (
      payload.apartmentName !== undefined ||
      payload.apartment !== undefined ||
      payload.tower !== undefined ||
      payload.flatNumber !== undefined ||
      payload.flatNo !== undefined ||
      payload.placeName !== undefined ||
      payload.location !== undefined ||
      payload.complaintScope !== undefined
    ) {
      request.property = {
        ...(request.property || {}),
        ...(payload.apartmentName !== undefined || payload.apartment !== undefined
          ? { apartmentName: payload.apartmentName ?? payload.apartment }
          : {}),
        ...(payload.tower !== undefined ? { tower: payload.tower } : {}),
        ...(payload.flatNumber !== undefined || payload.flatNo !== undefined
          ? { flatNumber: payload.flatNumber ?? payload.flatNo }
          : {}),
        ...(payload.placeName !== undefined || payload.location !== undefined
          ? { placeName: payload.placeName ?? payload.location }
          : {}),
        ...(payload.complaintScope !== undefined ? { complaintScope: payload.complaintScope } : {})
      };
    }
    if (payload.residentName !== undefined || payload.resident !== undefined || payload.residentPhone !== undefined) {
      request.requester = {
        ...(request.requester || {}),
        ...(payload.residentName !== undefined || payload.resident !== undefined
          ? { name: payload.residentName ?? payload.resident }
          : {}),
        ...(payload.residentPhone !== undefined ? { phone: payload.residentPhone } : {})
      };
    }
    if (payload.targetDate !== undefined) request.targetDate = payload.targetDate;
    if (Array.isArray(payload.materials)) request.materials = payload.materials;
    if (Array.isArray(payload.images)) request.images = payload.images;
    if (payload.caseOrderId) request.caseOrderId = payload.caseOrderId;

    request.metadata = {
      ...(request.metadata || {}),
      ...(payload.metadata || {}),
      ...(payload.specificLocation !== undefined ? { specificLocation: payload.specificLocation } : {}),
      ...(payload.raisedBy !== undefined ? { raisedBy: payload.raisedBy } : {}),
      ...(payload.residentPhone !== undefined ? { residentPhone: payload.residentPhone } : {})
    };

    if (Array.isArray(payload.assignments)) {
      await this.syncAssignments(request, payload.assignments, user, payload.targetDate || request.targetDate || '');
    }

    const hasAssignments = Array.isArray(payload.assignments) && payload.assignments.some((a) => a && (a.technicianId || a.name || a.technicianName));
    if (payload.status) {
      const nextStatus = this.normalizeStatusInput(payload.status);
      if (nextStatus) {
        request.status =
          hasAssignments &&
          [SERVICE_REQUEST_STATUS.PENDING, SERVICE_REQUEST_STATUS.APPROVED].includes(nextStatus)
            ? SERVICE_REQUEST_STATUS.ASSIGNED
            : nextStatus;
        if (request.status === SERVICE_REQUEST_STATUS.ON_HOLD && payload.holdReason !== undefined) {
          request.holdReason = payload.holdReason;
        } else if ([SERVICE_REQUEST_STATUS.RESOLVED, SERVICE_REQUEST_STATUS.CLOSED, SERVICE_REQUEST_STATUS.IN_PROGRESS, SERVICE_REQUEST_STATUS.ASSIGNED].includes(request.status)) {
          request.holdReason = '';
        }
      }
    } else {
      if (hasAssignments && [SERVICE_REQUEST_STATUS.PENDING, SERVICE_REQUEST_STATUS.APPROVED].includes(request.status)) {
        request.status = SERVICE_REQUEST_STATUS.ASSIGNED;
      }
      if (payload.holdReason !== undefined) {
        request.holdReason = payload.holdReason;
      }
    }

    request.history.push({
      action: 'UPDATED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: String(user.userId || 'AGENCY-PORTAL'),
      reason: payload.note || `Updated details${Array.isArray(payload.assignments) ? ` (${payload.assignments.length} technician slot(s))` : ''}`,
      timestamp: new Date()
    });

    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property?.propertyId || 'PROP-01',
      actorId: String(user.userId || 'AGENCY-PORTAL'),
      action: 'UPDATE_SERVICE_REQUEST',
      fromStatus: oldStatus,
      toStatus: request.status
    });

    return this.getById(request.publicId);
  }

  /**
   * Flexible status transition for Agency & Admin portals
   */
  static async updateStatus(id, { status, reason, note } = {}, user = {}) {
    const nextStatus = this.normalizeStatusInput(status);
    if (!nextStatus) {
      throw ApiError.badRequest(`Unsupported status: ${status}`);
    }
    if (nextStatus === SERVICE_REQUEST_STATUS.ON_HOLD) {
      return this.hold(id, reason || note || 'Awaiting clearance / spare parts', user);
    }
    if (nextStatus === SERVICE_REQUEST_STATUS.RESOLVED) {
      return this.resolve(id, user);
    }
    if (nextStatus === SERVICE_REQUEST_STATUS.CLOSED) {
      return this.close(id, user);
    }

    const request = await this.getById(id);
    const oldStatus = request.status;
    request.status = nextStatus;
    if (nextStatus !== SERVICE_REQUEST_STATUS.ON_HOLD) {
      request.holdReason = '';
    }
    request.history.push({
      action: 'STATUS_UPDATED',
      fromStatus: oldStatus,
      toStatus: nextStatus,
      performedBy: String(user.userId || 'AGENCY-PORTAL'),
      reason: note || reason || `Stage updated to ${nextStatus}`,
      timestamp: new Date()
    });
    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property?.propertyId || 'PROP-01',
      actorId: String(user.userId || 'AGENCY-PORTAL'),
      action: 'UPDATE_STATUS',
      fromStatus: oldStatus,
      toStatus: nextStatus,
      reason: note || reason
    });

    return this.getById(request.publicId);
  }

  /**
   * Delete a service request and its linked work orders/assignments
   */
  static async remove(id, user = {}) {
    const request = await this.getById(id);
    const woIds = (request.workOrderIds || []).map((w) => w?._id || w);
    if (woIds.length > 0) {
      await WorkOrderAssignment.deleteMany({
        $or: [{ workOrderId: { $in: woIds } }, { serviceRequestId: request._id }]
      });
      await WorkOrder.deleteMany({ _id: { $in: woIds } });
    } else {
      await WorkOrderAssignment.deleteMany({ serviceRequestId: request._id });
      await WorkOrder.deleteMany({ serviceRequestId: request._id });
    }

    await ServiceRequest.deleteOne({ _id: request._id });

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property?.propertyId || 'PROP-01',
      actorId: String(user.userId || 'AGENCY-PORTAL'),
      action: 'DELETE_SERVICE_REQUEST',
      fromStatus: request.status,
      toStatus: 'DELETED'
    });

    return { deleted: true, publicId: request.publicId };
  }

  /**
   * Find request by publicId, caseOrderId, or ObjectId
   */
  static async getById(id) {
    const orClauses = [{ publicId: id }, { caseOrderId: id }];
    if (mongoose.Types.ObjectId.isValid(id)) {
      orClauses.push({ _id: id });
    }
    const request = await ServiceRequest.findOne({ $or: orClauses }).populate({
      path: 'workOrderIds',
      populate: { path: 'assignmentIds' }
    });

    if (!request) {
      throw ApiError.notFound(`Service request not found: ${id}`);
    }
    return request;
  }

  /**
   * List and filter service requests
   */
  static async list(filters = {}, query = {}) {
    const { page, limit, skip } = getPaginationParams(query);
    const mongoFilter = {};
    const andClauses = [];

    if (filters.priority) mongoFilter.priority = filters.priority;
    if (filters.category) mongoFilter['classification.category'] = filters.category;
    if (filters.propertyId) mongoFilter['property.propertyId'] = filters.propertyId;
    if (filters.sourceApplication) mongoFilter['source.application'] = filters.sourceApplication;

    if (filters.householdId) {
      const residentOr = [{ 'property.householdId': filters.householdId }];
      if (filters.residentFlatNumber) {
        const cleanFlat = String(filters.residentFlatNumber).trim();
        if (filters.residentPropertyId) {
          residentOr.push({
            'property.propertyId': String(filters.residentPropertyId),
            'property.flatNumber': cleanFlat
          });
        } else {
          residentOr.push({ 'property.flatNumber': cleanFlat });
        }
      }
      if (filters.residentUserId) {
        residentOr.push({ 'requester.userId': String(filters.residentUserId) });
      }
      andClauses.push({ $or: residentOr });
    }

    if (filters.agencyId || filters.agencyEmail) {
      const agencyOr = [];
      if (filters.agencyId) {
        agencyOr.push({ 'assignedAgency.agencyId': String(filters.agencyId) });
      }
      if (filters.agencyEmail) {
        agencyOr.push({ 'assignedAgency.agencyEmail': String(filters.agencyEmail).trim().toLowerCase() });
      }
      // Include legacy unrouted requests that don't yet have assignedAgency stamped
      agencyOr.push({ 'assignedAgency.agencyId': { $exists: false } });
      agencyOr.push({ 'assignedAgency.agencyId': null });
      agencyOr.push({ 'assignedAgency.agencyId': '' });
      andClauses.push({ $or: agencyOr });
    }

    // Snapshot base scope filter (before status/search/category) for summary statusCounts
    const baseScopeFilter = { ...mongoFilter };
    if (andClauses.length > 0) {
      baseScopeFilter.$and = [...andClauses];
    }
    if (filters.excludePendingApproval) {
      const excluded = [SERVICE_REQUEST_STATUS.PENDING_APPROVAL, SERVICE_REQUEST_STATUS.REJECTED];
      baseScopeFilter.status = { $nin: excluded };
    }

    if (filters.uiStatus && filters.uiStatus !== 'all') {
      const ui = String(filters.uiStatus).trim();
      const nonCommon = { 'property.complaintScope': { $not: /common/i } };
      const isCommon = { 'property.complaintScope': /common/i };
      if (ui === 'Submitted') {
        andClauses.push({
          $or: [
            { ...nonCommon, status: { $in: ['PENDING', 'PENDING_APPROVAL'] } },
            { ...isCommon, status: { $ne: 'CLOSED' } }
          ]
        });
      } else if (ui === 'Assigned') {
        andClauses.push({ ...nonCommon, status: { $in: ['APPROVED', 'ASSIGNED'] } });
      } else if (ui === 'In Progress') {
        andClauses.push({ ...nonCommon, status: 'IN_PROGRESS' });
      } else if (ui === 'On Hold') {
        andClauses.push({ ...nonCommon, status: 'ON_HOLD' });
      } else if (ui === 'Completed') {
        andClauses.push({ ...nonCommon, status: 'RESOLVED' });
      } else if (ui === 'Closed') {
        andClauses.push({ status: 'CLOSED' });
      } else if (ui === 'Cancelled') {
        andClauses.push({ ...nonCommon, status: { $in: ['CANCELLED', 'REJECTED'] } });
      }
    } else if (filters.status) {
      mongoFilter.status = filters.status;
    }

    if (filters.excludePendingApproval) {
      const excluded = [SERVICE_REQUEST_STATUS.PENDING_APPROVAL, SERVICE_REQUEST_STATUS.REJECTED];
      mongoFilter.status = mongoFilter.status
        ? { $eq: mongoFilter.status, $nin: excluded }
        : { $nin: excluded };
    }

    if (filters.search && String(filters.search).trim()) {
      const escaped = String(filters.search)
        .trim()
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(escaped, 'i');
      andClauses.push({
        $or: [
          { publicId: rx },
          { caseOrderId: rx },
          { title: rx },
          { description: rx },
          { 'classification.category': rx },
          { 'property.placeName': rx }
        ]
      });
    }

    if (andClauses.length > 0) {
      mongoFilter.$and = andClauses;
    }

    const [items, total, allForCounts] = await Promise.all([
      ServiceRequest.find(mongoFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate({
          path: 'workOrderIds',
          populate: { path: 'assignmentIds' }
        })
        .lean(),
      ServiceRequest.countDocuments(mongoFilter),
      ServiceRequest.find(baseScopeFilter).select('status property.complaintScope').lean()
    ]);

    const uiStatusMap = {
      PENDING: 'Submitted',
      PENDING_APPROVAL: 'Submitted',
      APPROVED: 'Assigned',
      ASSIGNED: 'Assigned',
      IN_PROGRESS: 'In Progress',
      ON_HOLD: 'On Hold',
      RESOLVED: 'Completed',
      CLOSED: 'Closed',
      CANCELLED: 'Cancelled',
      REJECTED: 'Cancelled'
    };
    const statusCounts = {
      all: allForCounts.length,
      Submitted: 0,
      Assigned: 0,
      'In Progress': 0,
      Completed: 0,
      Closed: 0,
      'On Hold': 0,
      Cancelled: 0,
      active: 0
    };
    for (const row of allForCounts) {
      const isCommon = String(row.property?.complaintScope || '').toLowerCase().includes('common');
      const raw = row.status || 'PENDING';
      const ui = isCommon && raw !== 'CLOSED' ? 'Submitted' : (uiStatusMap[raw] || 'Submitted');
      statusCounts[ui] = (statusCounts[ui] || 0) + 1;
      if (ui !== 'Closed' && ui !== 'Completed' && ui !== 'Cancelled') {
        statusCounts.active += 1;
      }
    }

    return {
      items,
      pagination: buildPaginationMeta(total, page, limit),
      statusCounts
    };
  }

  /**
   * Approve a service request (RWA or Agency)
   */
  static async approve(id, reason, user) {
    ApprovalPolicyBusinessService.assertCanApproveServiceRequest(user);
    const request = await this.getById(id);

    WorkOrderLifecycleBusinessService.assertValidServiceRequestTransition(
      request.status,
      SERVICE_REQUEST_STATUS.APPROVED
    );

    const oldStatus = request.status;
    request.status = SERVICE_REQUEST_STATUS.APPROVED;
    if (!request.assignedAgency?.agencyId) {
      const routed = await AgencyRoutingBusinessService.resolveAgencyForRequest({
        category: request.classification?.category,
        propertyId: request.property?.propertyId,
        apartmentName: request.property?.apartmentName
      });
      if (routed) {
        request.assignedAgency = routed;
      }
    }
    request.approval = {
      required: true,
      status: 'APPROVED',
      approvedBy: user.userId,
      approvedAt: new Date(),
      reason: reason || 'Approved by authority'
    };
    request.history.push({
      action: 'APPROVED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId,
      reason: request.assignedAgency?.agencyName
        ? `${reason || 'Approved by RWA'} — Routed to ${request.assignedAgency.agencyName}`
        : reason
    });

    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'APPROVE',
      fromStatus: oldStatus,
      toStatus: request.status,
      reason
    });

    await OutboxService.publish({
      eventType: 'service-request.approved',
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      payload: {
        publicId: request.publicId,
        status: request.status,
        assignedAgency: request.assignedAgency
      },
      destination: 'AGENCY'
    });

    return request;
  }

  /**
   * Reject a service request
   */
  static async reject(id, reason, user) {
    ApprovalPolicyBusinessService.assertCanApproveServiceRequest(user);
    const request = await this.getById(id);

    WorkOrderLifecycleBusinessService.assertValidServiceRequestTransition(
      request.status,
      SERVICE_REQUEST_STATUS.REJECTED
    );

    const oldStatus = request.status;
    request.status = SERVICE_REQUEST_STATUS.REJECTED;
    request.approval = {
      required: true,
      status: 'REJECTED',
      approvedBy: user.userId,
      approvedAt: new Date(),
      reason: reason || 'Rejected'
    };
    request.history.push({
      action: 'REJECTED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId,
      reason
    });

    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'REJECT',
      fromStatus: oldStatus,
      toStatus: request.status,
      reason
    });

    await OutboxService.publish({
      eventType: 'service-request.rejected',
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      payload: { publicId: request.publicId, status: request.status, reason }
    });

    return request;
  }

  /**
   * Put service request on hold
   */
  static async hold(id, reason, user) {
    const request = await this.getById(id);
    WorkOrderLifecycleBusinessService.assertValidServiceRequestTransition(
      request.status,
      SERVICE_REQUEST_STATUS.ON_HOLD
    );

    const oldStatus = request.status;
    request.status = SERVICE_REQUEST_STATUS.ON_HOLD;
    request.holdReason = reason || '';
    request.history.push({
      action: 'PUT_ON_HOLD',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId,
      reason
    });

    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'HOLD',
      fromStatus: oldStatus,
      toStatus: request.status,
      reason
    });

    return request;
  }

  /**
   * Resume service request from hold
   */
  static async resume(id, user) {
    const request = await this.getById(id);
    if (request.status !== SERVICE_REQUEST_STATUS.ON_HOLD) {
      throw ApiError.badRequest('Service request is not currently on hold');
    }

    const nextStatus = request.workOrderIds.length > 0
      ? SERVICE_REQUEST_STATUS.IN_PROGRESS
      : SERVICE_REQUEST_STATUS.ASSIGNED;

    const oldStatus = request.status;
    request.status = nextStatus;
    request.holdReason = '';
    request.history.push({
      action: 'RESUMED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId
    });

    await request.save();

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'RESUME',
      fromStatus: oldStatus,
      toStatus: request.status
    });

    return request;
  }

  /**
   * Resolve service request
   */
  static async resolve(id, user) {
    const request = await this.getById(id);
    WorkOrderLifecycleBusinessService.assertValidServiceRequestTransition(
      request.status,
      SERVICE_REQUEST_STATUS.RESOLVED
    );

    const oldStatus = request.status;
    request.status = SERVICE_REQUEST_STATUS.RESOLVED;
    request.holdReason = '';
    request.history.push({
      action: 'RESOLVED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId
    });

    await request.save();

    await WorkOrder.updateMany(
      { serviceRequestId: request._id },
      { $set: { status: WORK_ORDER_STATUS.RESOLVED, updatedBy: String(user.userId || 'AGENCY-PORTAL') } }
    );
    await WorkOrderAssignment.updateMany(
      { serviceRequestId: request._id },
      { $set: { status: ASSIGNMENT_STATUS.COMPLETED, completedAt: new Date() } }
    );

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'RESOLVE',
      fromStatus: oldStatus,
      toStatus: request.status
    });

    await OutboxService.publish({
      eventType: 'service-request.resolved',
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      payload: { publicId: request.publicId, status: request.status }
    });

    return request;
  }

  /**
   * Close service request
   */
  static async close(id, user, body = {}) {
    const request = await this.getById(id);
    WorkOrderLifecycleBusinessService.assertValidServiceRequestTransition(
      request.status,
      SERVICE_REQUEST_STATUS.CLOSED
    );

    const isCommonArea = String(request.property?.complaintScope || '').toLowerCase().includes('common');
    const oldStatus = request.status;
    const closeFeedback = String(body?.reason || body?.note || '').trim();
    request.status = SERVICE_REQUEST_STATUS.CLOSED;
    request.holdReason = '';
    request.metadata = {
      ...(request.metadata || {}),
      closedAt: new Date().toISOString(),
      closedBy: String(user.name || user.userId || 'RESIDENT'),
      ...(closeFeedback ? { closureFeedback: closeFeedback } : {})
    };
    request.markModified('metadata');
    request.history.push({
      action: 'CLOSED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: user.userId,
      reason: isCommonArea
        ? 'Work completed. Thank you notification issued to residence.'
        : (closeFeedback ? `Confirmed Done: ${closeFeedback}` : 'Confirmed Done & closed by resident')
    });

    await request.save();

    // Update linked WorkOrders and WorkOrderAssignments to CLOSED so Technician Portal sees Closed status
    await WorkOrder.updateMany(
      { serviceRequestId: request._id },
      { $set: { status: WORK_ORDER_STATUS.CLOSED, updatedBy: String(user.userId || 'REQUESTER') } }
    );
    await WorkOrderAssignment.updateMany(
      { serviceRequestId: request._id },
      { $set: { status: ASSIGNMENT_STATUS.CLOSED } }
    );

    // Sync closure to SQL Maintenance ticket when linked by caseOrderId (CO-... / MNT-...)
    const caseKey = String(request.caseOrderId || '').trim();
    if (/^(CO-|MNT-|maint-|\d+$)/i.test(caseKey)) {
      const webApiBase = (process.env.WEB_API_BASE || 'http://localhost:5286').replace(/\/+$/, '');
      fetch(`${webApiBase}/api/Maintenance/${encodeURIComponent(caseKey)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'Closed' }),
        signal: AbortSignal.timeout(3000)
      }).catch(() => {});
    }

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property.propertyId,
      actorId: user.userId,
      action: 'CLOSE',
      fromStatus: oldStatus,
      toStatus: request.status
    });

    await OutboxService.publish({
      eventType: isCommonArea ? 'service-request.common-area-completed' : 'service-request.closed',
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      payload: {
        publicId: request.publicId,
        status: request.status,
        complaintScope: request.property?.complaintScope,
        thankYouMessage: isCommonArea
          ? `Thank you! Your common area request (${request.publicId}: ${request.title}) has been completed.`
          : undefined
      },
      destination: isCommonArea ? 'RESIDENCE' : 'ALL'
    });

    return request;
  }

  /**
   * Reopen a completed/resolved service request if requester found remaining issues
   */
  static async reopen(id, reason, user = {}) {
    const request = await this.getById(id);
    if (![SERVICE_REQUEST_STATUS.RESOLVED, SERVICE_REQUEST_STATUS.CLOSED].includes(request.status)) {
      throw ApiError.conflict(`Cannot reopen request in ${request.status} status`);
    }

    const oldStatus = request.status;
    request.status = SERVICE_REQUEST_STATUS.IN_PROGRESS;
    request.holdReason = '';
    const reopenNote = String(reason || '').trim() || 'Reopened by requester: issue requires follow-up.';
    request.metadata = {
      ...(request.metadata || {}),
      notDoneReason: reopenNote,
      lastReopenedAt: new Date().toISOString(),
      lastReopenedBy: String(user.name || user.userId || 'REQUESTER')
    };
    request.markModified('metadata');
    request.history.push({
      action: 'REOPENED',
      fromStatus: oldStatus,
      toStatus: request.status,
      performedBy: String(user.userId || 'REQUESTER'),
      reason: `Not Done: ${reopenNote}`,
      timestamp: new Date()
    });
    await request.save();

    await WorkOrder.updateMany(
      { serviceRequestId: request._id },
      { $set: { status: WORK_ORDER_STATUS.IN_PROGRESS, updatedBy: String(user.userId || 'REQUESTER') } }
    );
    const assignments = await WorkOrderAssignment.find({ serviceRequestId: request._id });
    for (const asg of assignments) {
      asg.status = ASSIGNMENT_STATUS.IN_PROGRESS;
      asg.notes.push({
        noteId: `note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: `Reopened by Requester: ${reopenNote}`,
        createdAt: new Date(),
        createdBy: user.name || user.role || 'Requester'
      });
      await asg.save();
    }

    const caseKey = String(request.caseOrderId || '').trim();
    if (/^(CO-|MNT-|maint-|\d+$)/i.test(caseKey)) {
      const webApiBase = (process.env.WEB_API_BASE || 'http://localhost:5286').replace(/\/+$/, '');
      fetch(`${webApiBase}/api/Maintenance/${encodeURIComponent(caseKey)}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'In Progress' }),
        signal: AbortSignal.timeout(3000)
      }).catch(() => {});
      fetch(`${webApiBase}/api/Maintenance/${encodeURIComponent(caseKey)}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminName: user.name || 'Requester',
          message: `Reopened by Requester: ${reopenNote}`,
          status: 'In Progress'
        }),
        signal: AbortSignal.timeout(3000)
      }).catch(() => {});
    }

    await AuditService.log({
      aggregateType: 'ServiceRequest',
      aggregateId: request.publicId,
      propertyId: request.property?.propertyId || 'PROP-01',
      actorId: String(user.userId || 'REQUESTER'),
      action: 'REOPEN',
      fromStatus: oldStatus,
      toStatus: request.status,
      reason: reopenNote
    });

    return this.getById(request.publicId);
  }
}

module.exports = ServiceRequestService;

