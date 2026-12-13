const mongoose = require('mongoose');

const PushConfigSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'vapid' },
    publicKey: { type: String, required: true },
    privateKey: { type: String, required: true },
    subject: { type: String, default: 'mailto:support@beeproperty.com' }
  },
  { timestamps: true }
);

module.exports = mongoose.model('PushConfig', PushConfigSchema);
