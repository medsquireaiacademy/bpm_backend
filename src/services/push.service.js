const webpush = require('web-push');
const PushConfig = require('../models/PushConfig.model');
const PushSubscription = require('../models/PushSubscription.model');

let vapidInitPromise = null;
let cachedPublicKey = '';

async function ensureVapidConfigured() {
  if (cachedPublicKey) return cachedPublicKey;
  if (vapidInitPromise) return vapidInitPromise;

  vapidInitPromise = (async () => {
    const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    const envSubj = String(process.env.VAPID_SUBJECT || 'mailto:support@beeproperty.com').trim();

    if (envPub && envPriv) {
      webpush.setVapidDetails(envSubj, envPub, envPriv);
      cachedPublicKey = envPub;
      return cachedPublicKey;
    }

    let doc = await PushConfig.findOne({ key: 'vapid' });
    if (!doc) {
      const keys = webpush.generateVAPIDKeys();
      doc = await PushConfig.create({
        key: 'vapid',
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        subject: envSubj
      });
    }

    webpush.setVapidDetails(doc.subject || envSubj, doc.publicKey, doc.privateKey);
    cachedPublicKey = doc.publicKey;
    return cachedPublicKey;
  })();

  try {
    return await vapidInitPromise;
  } finally {
    vapidInitPromise = null;
  }
}

class PushService {
  static async getPublicKey() {
    const publicKey = await ensureVapidConfigured();
    return { publicKey };
  }

  static async subscribe(payload = {}, user = {}) {
    const sub = payload.subscription || payload;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      throw new Error('Invalid push subscription payload.');
    }

    const portalRaw = String(payload.portal || '').toUpperCase();
    const roleRaw = String(user.role || user.rawRole || '').toUpperCase();
    const portal = ['RESIDENCE', 'SECURITY', 'ADMIN', 'RWA', 'AGENCY', 'TECHNICIAN'].includes(portalRaw)
      ? portalRaw
      : roleRaw.includes('SECURITY')
        ? 'SECURITY'
        : 'RESIDENCE';

    const doc = await PushSubscription.findOneAndUpdate(
      { endpoint: String(sub.endpoint) },
      {
        $set: {
          endpoint: String(sub.endpoint),
          keys: {
            p256dh: String(sub.keys.p256dh),
            auth: String(sub.keys.auth)
          },
          expirationTime: sub.expirationTime || null,
          portal,
          userId: String(user.userId || user.id || 'UNKNOWN'),
          role: roleRaw,
          propertyId: String(payload.propertyId || user.propertyId || ''),
          householdId: String(payload.householdId || user.householdId || ''),
          flatNumber: String(payload.flatNumber || user.flatNumber || '').trim(),
          phone: String(user.phone || ''),
          userAgent: String(payload.userAgent || '')
        }
      },
      { upsert: true, new: true }
    );

    return doc;
  }

  static async unsubscribe(endpoint) {
    if (!endpoint) return { deletedCount: 0 };
    return PushSubscription.deleteMany({ endpoint: String(endpoint) });
  }

  static async sendToSubscriptions(subscriptions = [], notificationPayload = {}) {
    if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
      return { sent: 0, failed: 0 };
    }
    await ensureVapidConfigured();
    const bodyStr = JSON.stringify(notificationPayload);

    let sent = 0;
    let failed = 0;
    await Promise.all(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }
            },
            bodyStr,
            { TTL: 180, urgency: 'high' }
          );
          sent += 1;
        } catch (err) {
          failed += 1;
          const status = err?.statusCode;
          if (status === 404 || status === 410) {
            await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
          }
        }
      })
    );
    return { sent, failed };
  }

  static async notifyResidentArrival(accessRequest, { isRing = false } = {}) {
    if (!accessRequest) return { sent: 0, failed: 0 };
    const propertyId = String(accessRequest.propertyId || '').trim();
    const flatNumber = String(accessRequest.flatNumber || '').trim();
    const householdId = String(accessRequest.householdId || '').trim();

    const orFlat = [];
    if (flatNumber) {
      orFlat.push({ flatNumber: new RegExp(`^${flatNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    }
    if (householdId) {
      orFlat.push({ householdId });
    }

    const filter = { portal: 'RESIDENCE' };
    if (propertyId && propertyId !== 'PROP-SECURITY-01') {
      filter.propertyId = propertyId;
    }
    if (orFlat.length > 0) {
      filter.$or = orFlat;
    }

    let subs = await PushSubscription.find(filter).lean();
    if (subs.length === 0 && orFlat.length > 0 && propertyId) {
      // Fallback if resident subscribed without flatNumber mapped in SQL claim
      subs = await PushSubscription.find({ portal: 'RESIDENCE', propertyId }).lean();
    }

    const visitorName = accessRequest.visitor?.name || 'Visitor';
    const company = accessRequest.visitor?.organization ? ` (${accessRequest.visitor.organization})` : '';
    const gate = accessRequest.accessGate || 'Main Gate';
    const flatLabel = flatNumber ? `Flat ${flatNumber}` : 'your flat';

    return this.sendToSubscriptions(subs, {
      type: isRing ? 'GATE_RING' : 'GATE_ARRIVAL',
      requestId: accessRequest.publicId,
      title: isRing ? `Security Ring: ${visitorName}` : `Visitor at ${gate}: ${visitorName}`,
      body: `${visitorName}${company} is waiting at ${gate} for ${flatLabel}. Tap Allow or Deny.`,
      tag: `bee-gate-${accessRequest.publicId}`,
      url: '/visitors',
      visitorName,
      flatNumber,
      gate,
      actions: [
        { action: 'approve', title: 'Allow Entry' },
        { action: 'reject', title: 'Deny' }
      ]
    });
  }

  static async notifySecurityDecision(accessRequest, decision, issuedPass = null) {
    if (!accessRequest) return { sent: 0, failed: 0 };
    const propertyId = String(accessRequest.propertyId || '').trim();
    let subs = await PushSubscription.find({
      portal: 'SECURITY',
      ...(propertyId ? { $or: [{ propertyId }, { propertyId: '' }, { propertyId: 'PROP-SECURITY-01' }] } : {})
    }).lean();

    if (subs.length === 0) {
      subs = await PushSubscription.find({ portal: 'SECURITY' }).lean();
    }

    const visitorName = accessRequest.visitor?.name || 'Visitor';
    const flatLabel = accessRequest.flatNumber ? `Flat ${accessRequest.flatNumber}` : 'Residence';
    const isApproved = decision === 'APPROVE' || decision === 'APPROVED';

    return this.sendToSubscriptions(subs, {
      type: 'GATE_DECISION',
      decision: isApproved ? 'APPROVED' : 'REJECTED',
      requestId: accessRequest.publicId,
      passPublicId: issuedPass?.publicId || '',
      title: isApproved ? `Gate Pass Allowed: ${visitorName}` : `Gate Entry Denied: ${visitorName}`,
      body: isApproved
        ? `${flatLabel} approved ${visitorName}. Tap to Allow In at gate.`
        : `${flatLabel} denied entry for ${visitorName}.`,
      tag: `bee-sec-decision-${accessRequest.publicId}`,
      url: '/',
      actions: []
    });
  }
}

module.exports = PushService;
