const { z } = require('zod');

const approvalSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().optional()
});

const statusUpdateSchema = z.object({
  status: z.string().min(1, 'status is required'),
  reason: z.string().optional(),
  note: z.string().optional()
}).passthrough();

const holdResumeSchema = z.object({
  reason: z.string().min(1, 'Reason is required')
});

const createServiceRequestSchema = z.object({
  title: z.string().optional(),
  caseTitle: z.string().optional(),
  description: z.string().min(1, 'Description is required'),
  category: z.string().optional(),
  serviceType: z.string().optional(),
  services: z.array(z.string()).optional(),
  priority: z.string().optional(),
  raisedBy: z.string().optional(),
  resident: z.string().optional(),
  residentName: z.string().optional(),
  residentPhone: z.string().optional(),
  propertyId: z.string().optional(),
  apartment: z.string().optional(),
  apartmentName: z.string().optional(),
  tower: z.string().optional(),
  flatNo: z.string().optional(),
  flatNumber: z.string().optional(),
  location: z.string().optional(),
  placeName: z.string().optional(),
  specificLocation: z.string().optional(),
  complaintScope: z.string().optional(),
  targetDate: z.string().optional(),
  technicianId: z.string().optional(),
  technicianName: z.string().optional(),
  assignments: z.array(z.any()).optional(),
  materials: z.array(z.any()).optional(),
  images: z.array(z.string()).optional(),
  caseOrderId: z.string().optional(),
  securityPassType: z.string().optional(),
  dailyWorkFrequency: z.string().optional(),
  hasAudioVoiceNote: z.boolean().optional(),
  audio: z.any().optional(),
  metadata: z.record(z.any()).optional()
}).passthrough();

const updateServiceRequestSchema = z.object({
  title: z.string().optional(),
  caseTitle: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  serviceType: z.string().optional(),
  services: z.array(z.string()).optional(),
  priority: z.string().optional(),
  status: z.string().optional(),
  holdReason: z.string().optional(),
  targetDate: z.string().optional(),
  apartment: z.string().optional(),
  apartmentName: z.string().optional(),
  tower: z.string().optional(),
  flatNo: z.string().optional(),
  flatNumber: z.string().optional(),
  location: z.string().optional(),
  placeName: z.string().optional(),
  specificLocation: z.string().optional(),
  complaintScope: z.string().optional(),
  resident: z.string().optional(),
  residentName: z.string().optional(),
  residentPhone: z.string().optional(),
  raisedBy: z.string().optional(),
  materials: z.array(z.any()).optional(),
  images: z.array(z.string()).optional(),
  assignments: z.array(z.any()).optional(),
  caseOrderId: z.string().optional(),
  workOrderId: z.string().optional(),
  metadata: z.record(z.any()).optional(),
  note: z.string().optional()
}).passthrough();

module.exports = {
  approvalSchema,
  statusUpdateSchema,
  holdResumeSchema,
  createServiceRequestSchema,
  updateServiceRequestSchema
};

