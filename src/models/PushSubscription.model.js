const mongoose = require('mongoose');

const PushSubscriptionSchema = new mongoose.Schema(
  {
    channel: { type: String, enum: ['WEB_PUSH', 'FCM'], default: 'WEB_PUSH', index: true },
    endpoint: { type: String, required: true, unique: true, index: true },
    keys: {
      p256dh: { type: String, default: '' },
      auth: { type: String, default: '' }
    },
    fcmToken: { type: String, default: undefined },
    platform: { type: String, enum: ['web', 'android', 'ios'], default: 'web' },
    deviceId: { type: String, default: '' },
    appVersion: { type: String, default: '' },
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
PushSubscriptionSchema.index({ fcmToken: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('PushSubscription', PushSubscriptionSchema);
