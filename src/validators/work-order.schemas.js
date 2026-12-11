const { z } = require('zod');

const assignmentInputSchema = z.object({
  soId: z.string().optional(),
  technicianId: z.string().min(1, 'technicianId is required'),
  technicianName: z.string().optional(),
  name: z.string().optional(),
  role: z.string().min(1, 'role is required'),
  skill: z.string().optional(),
  mobile: z.string().optional(),
  instructions: z.string().optional(),
  assignedDate: z.string().optional(),
  targetDate: z.string().optional(),
  status: z.string().optional()
}).passthrough();

const dispatchSchema = z.object({
  caseOrderId: z.string().optional(),
  technicianIds: z.array(z.string()).optional(),
  targetDate: z.string().optional(),
  instructions: z.string().optional(),
  assignments: z.array(assignmentInputSchema).min(1, 'At least one technician assignment is required'),
  createTechnicianGatePass: z.boolean().optional().default(false)
}).passthrough();

const addAssignmentSchema = assignmentInputSchema;

const updateAssignmentSchema = z.object({
  technicianId: z.string().optional(),
  technicianName: z.string().optional(),
  role: z.string().optional(),
  instructions: z.string().optional(),
  targetDate: z.string().optional(),
  status: z.string().optional()
});

module.exports = {
  dispatchSchema,
  addAssignmentSchema,
  updateAssignmentSchema
};

