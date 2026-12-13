const mongoose = require('mongoose');

const PushSubscriptionSchema = new mongoose.Schema(
  {
    endpoint: { type: String, required: true, unique: true, index: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true }
    },
    expirationTime: { type: Number, default: null },
    portal: { type: String, enum: ['RESIDENCE', 'SECURITY', 'ADMIN', 'RWA', 'AGENCY', 'TECHNICIAN'], required: true, index: true },
    userId: { type: String, required: true, index: true },
    role: { type: String, default: '' },
    propertyId: { type: String, default: '', index: true },
    householdId: { type: String, default: '', index: true },
    flatNumber: { type: String, default: '', index: true },
    phone: { type: String, default: '' },
    userAgent: { type: String, default: '' }
  },
  { timestamps: true }
);

PushSubscriptionSchema.index({ portal: 1, propertyId: 1, flatNumber: 1 });
PushSubscriptionSchema.index({ portal: 1, propertyId: 1, householdId: 1 });

module.exports = mongoose.model('PushSubscription', PushSubscriptionSchema);
