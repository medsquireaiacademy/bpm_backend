const mongoose = require('mongoose');
const { connectDatabase } = require('../src/config/database');
const GatePass = require('../src/models/GatePass.model');
const GatePassRequest = require('../src/models/GatePassRequest.model');
const ServiceRequest = require('../src/models/ServiceRequest.model');
const WorkOrder = require('../src/models/WorkOrder.model');
const WorkOrderAssignment = require('../src/models/WorkOrderAssignment.model');
const GateAccessEvent = require('../src/models/GateAccessEvent.model');
const { GATE_PASS_STATUS, GATE_PASS_REQUEST_STATUS } = require('../src/config/constants');
const { sha256 } = require('../src/utils/crypto');

const seedData = async () => {
  await connectDatabase();
  console.log('[Seed] Removing ALL login users and clearing legacy MongoDB collections...');

  // Purge all login/user records and non-gate legacy seed data from MongoDB.
  // Only Security & Residence Gate Permission Request data is seeded in MongoDB.
  await Promise.all([
    mongoose.connection.collection('users').deleteMany({}),
    ServiceRequest.deleteMany({}),
    WorkOrder.deleteMany({}),
    WorkOrderAssignment.deleteMany({}),
    GateAccessEvent.deleteMany({}),
    GatePass.deleteMany({}),
    GatePassRequest.deleteMany({})
  ]);

  console.log('[Seed] Seeding Security & Residence Gate Permission Request data only...');
  const now = new Date();
  const in24Hours = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const in4Hours = new Date(Date.now() + 4 * 60 * 60 * 1000);

  const residentPreApprovedReq = await GatePassRequest.create({
    publicId: 'GPR-SEED-001',
    source: {
      application: 'RESIDENCE',
      sourceRequestId: 'RES-GATE-001'
    },
    requestType: 'RESIDENT_GUEST',
    propertyId: '1',
    householdId: 'flat-202',
    apartmentName: 'Bee Royal Heights',
    flatNumber: '202',
    requestedBy: {
      userId: '2',
      name: 'Rajesh Kumar',
      role: 'RESIDENT'
    },
    visitor: {
      name: 'Neha Verma',
      phone: '+91 98111 22334',
      vehicleNumber: 'KA01AB1234',
      purpose: 'Family Visit'
    },
    expectedAt: now,
    validFrom: now,
    validUntil: in24Hours,
    accessGate: 'Main Gate',
    accessInstructions: 'Allow directly after verifying QR or OTP.',
    approval: {
      required: false,
      status: 'NOT_REQUIRED',
      approverId: '2',
      decidedAt: now
    },
    status: GATE_PASS_REQUEST_STATUS.APPROVED
  });

  const seededPass = await GatePass.create({
    publicId: 'PASS-SEED-001',
    passType: 'GUEST',
    requestId: residentPreApprovedReq._id,
    sourceApplication: 'RESIDENCE',
    propertyId: '1',
    householdId: 'flat-202',
    apartmentName: 'Bee Royal Heights',
    flatNumber: '202',
    visitor: {
      name: 'Neha Verma',
      phoneSnapshot: '+91 98111 22334',
      vehicleNumber: 'KA01AB1234',
      purpose: 'Family Visit'
    },
    validFrom: now,
    validUntil: in24Hours,
    accessGate: 'Main Gate',
    accessInstructions: 'Allow directly after verifying QR or OTP.',
    status: GATE_PASS_STATUS.ACTIVE,
    tokenHash: sha256('TEST_QR_TOKEN_123456'),
    otpHash: sha256('4892'),
    usagePolicy: 'MULTI_ENTRY_WITHIN_WINDOW',
    maxEntries: 5,
    issuedBy: '2',
    issuedAt: now
  });

  residentPreApprovedReq.issuedPassId = seededPass._id;
  await residentPreApprovedReq.save();

  const securityArrivalReq = await GatePassRequest.create({
    publicId: 'GPR-SEED-002',
    source: {
      application: 'SECURITY',
      sourceRequestId: 'SEC-GATE-001'
    },
    requestType: 'SECURITY_ARRIVAL',
    propertyId: '1',
    householdId: 'flat-202',
    apartmentName: 'Bee Royal Heights',
    flatNumber: '202',
    requestedBy: {
      userId: '6',
      name: 'Ramesh Guard',
      role: 'SECURITY_GUARD'
    },
    visitor: {
      name: 'Arjun Delivery (Courier Express)',
      phone: '+91 99001 12233',
      organization: 'Courier Express',
      category: 'Delivery',
      purpose: 'Parcel drop-off at Flat 202'
    },
    expectedAt: now,
    validFrom: now,
    validUntil: in4Hours,
    accessGate: 'North Gate',
    accessInstructions: 'Awaiting resident approval from Residence Portal.',
    approval: {
      required: true,
      status: 'PENDING'
    },
    status: GATE_PASS_REQUEST_STATUS.PENDING_APPROVAL
  });

  const userCount = await mongoose.connection.collection('users').countDocuments();
  console.log('[Seed] Done cleanly:');
  console.log(`  - MongoDB users count: ${userCount} (all login accounts live in SQL Auth.Users only)`);
  console.log(`  - Residence pre-approved gate permission request: ${residentPreApprovedReq.publicId} (Pass ${seededPass.publicId}, QR: TEST_QR_TOKEN_123456, OTP: 4892)`);
  console.log(`  - Security arrival gate permission request: ${securityArrivalReq.publicId} (Status: ${securityArrivalReq.status})`);

  await mongoose.connection.close();
  process.exit(0);
};

seedData().catch(err => {
  console.error('[Seed] Failed:', err);
  process.exit(1);
});
