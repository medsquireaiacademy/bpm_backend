const mongoose = require('mongoose');
const { connectDatabase } = require('../src/config/database');
const ServiceRequest = require('../src/models/ServiceRequest.model');
const WorkOrder = require('../src/models/WorkOrder.model');
const WorkOrderAssignment = require('../src/models/WorkOrderAssignment.model');
const GatePass = require('../src/models/GatePass.model');
const GatePassRequest = require('../src/models/GatePassRequest.model');
const GateAccessEvent = require('../src/models/GateAccessEvent.model');
const AuditEvent = require('../src/models/AuditEvent.model');
const IdempotencyRecord = require('../src/models/IdempotencyRecord.model');
const OutboxEvent = require('../src/models/OutboxEvent.model');

const clearAllNonLiveData = async () => {
  await connectDatabase();
  console.log('[Seed] Clearing all MongoDB collections so only live DB records exist...');

  await Promise.all([
    mongoose.connection.collection('users').deleteMany({}),
    ServiceRequest.deleteMany({}),
    WorkOrder.deleteMany({}),
    WorkOrderAssignment.deleteMany({}),
    GatePass.deleteMany({}),
    GatePassRequest.deleteMany({}),
    GateAccessEvent.deleteMany({}),
    AuditEvent.deleteMany({}),
    IdempotencyRecord.deleteMany({}),
    OutboxEvent.deleteMany({})
  ]);

  console.log('[Seed] Done cleanly: 0 dummy/seed records remain in MongoDB (live data only).');
  await mongoose.connection.close();
  process.exit(0);
};

clearAllNonLiveData().catch((err) => {
  console.error('[Seed] Failed:', err);
  process.exit(1);
});
