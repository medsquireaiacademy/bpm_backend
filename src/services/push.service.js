const webpush = require('web-push');
const fs = require('fs');
const { initializeApp, getApp, getApps, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const PushConfig = require('../models/PushConfig.model');
const PushSubscription = require('../models/PushSubscription.model');
const SocketService = require('../realtime/socket.service');

let vapidInitPromise = null;
let cachedPublicKey = '';
let fcmApp = null;
let fcmChecked = false;

function getFirebaseMessaging() {
  if (fcmChecked) {
    return fcmApp ? getMessaging(fcmApp) : null;
  }
  fcmChecked = true;
  try {
    let serviceAccount = null;
    const rawJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
    const jsonPath = String(
      process.env.FIREBASE_SERVICE_ACCOUNT_PATH || process.env.GOOGLE_APPLICATION_CREDENTIALS || ''
    ).trim();

    if (rawJson) {
      const decoded = rawJson.startsWith('{')
        ? rawJson
        : Buffer.from(rawJson, 'base64').toString('utf8');
      serviceAccount = JSON.parse(decoded);
    } else if (jsonPath && fs.existsSync(jsonPath)) {
      serviceAccount = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    }

    if (!serviceAccount) {
      return null;
    }

    fcmApp = getApps().length
      ? getApp()
      : initializeApp({
          credential: cert(serviceAccount)
        });
    return getMessaging(fcmApp);
  } catch (err) {
    console.warn('[FCM] Firebase Admin initialization skipped:', err.message);
    fcmApp = null;
    return null;
  }
}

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
    if (String(payload.channel || '').toUpperCase() === 'FCM' || payload.fcmToken) {
      return this.registerFcmDevice(payload, user);
    }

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
          channel: 'WEB_PUSH',
          endpoint: String(sub.endpoint),
          keys: {
            p256dh: String(sub.keys.p256dh),
            auth: String(sub.keys.auth)
          },
          platform: 'web',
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

  static async registerFcmDevice(payload = {}, user = {}) {
    const fcmToken = String(payload.fcmToken || payload.token || '').trim();
    if (!fcmToken) {
      throw new Error('fcmToken is required for FCM device registration.');
    }

    const portalRaw = String(payload.portal || '').toUpperCase();
    const roleRaw = String(user.role || user.rawRole || '').toUpperCase();
    const portal = ['RESIDENCE', 'SECURITY', 'ADMIN', 'RWA', 'AGENCY', 'TECHNICIAN'].includes(portalRaw)
      ? portalRaw
      : roleRaw.includes('SECURITY')
        ? 'SECURITY'
        : 'RESIDENCE';

    const platformRaw = String(payload.platform || 'android').toLowerCase();
    const platform = ['android', 'ios', 'web'].includes(platformRaw) ? platformRaw : 'android';
    const deviceId = String(payload.deviceId || '').trim();
    const endpoint = `fcm://${fcmToken}`;

    const filter = deviceId
      ? { $or: [{ fcmToken }, { channel: 'FCM', userId: String(user.userId || user.id || ''), deviceId }] }
      : { fcmToken };

    return PushSubscription.findOneAndUpdate(
      filter,
      {
        $set: {
          channel: 'FCM',
          endpoint,
          fcmToken,
          platform,
          deviceId,
          appVersion: String(payload.appVersion || ''),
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
  }

  static async unregisterFcmDevice({ fcmToken, deviceId } = {}, user = {}) {
    if (fcmToken) {
      return PushSubscription.deleteMany({ fcmToken: String(fcmToken).trim() });
    }
    if (deviceId && user?.userId) {
      return PushSubscription.deleteMany({
        channel: 'FCM',
        userId: String(user.userId),
        deviceId: String(deviceId).trim()
      });
    }
    return { deletedCount: 0 };
  }

  static async unsubscribe(endpoint) {
    if (!endpoint) return { deletedCount: 0 };
    return PushSubscription.deleteMany({ endpoint: String(endpoint) });
  }

  static async sendToSubscriptions(subscriptions = [], notificationPayload = {}) {
    if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
      return { sent: 0, failed: 0, fcmSent: 0, fcmSkippedOnline: 0 };
    }

    const webSubs = subscriptions.filter((s) => s.channel !== 'FCM' && s.keys?.p256dh && s.keys?.auth);
    const fcmSubs = subscriptions.filter((s) => s.channel === 'FCM' && s.fcmToken);

    let sent = 0;
    let failed = 0;
    let fcmSent = 0;
    let fcmSkippedOnline = 0;

    if (webSubs.length > 0) {
      await ensureVapidConfigured();
      const bodyStr = JSON.stringify(notificationPayload);

      await Promise.all(
        webSubs.map(async (sub) => {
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
    }

    if (fcmSubs.length > 0) {
      const messaging = getFirebaseMessaging();
      const stringData = Object.entries(notificationPayload.fcmData || notificationPayload).reduce(
        (acc, [k, v]) => {
          if (v !== undefined && v !== null && k !== 'actions' && k !== 'fcmData') {
            acc[k] = typeof v === 'string' ? v : JSON.stringify(v);
          }
          return acc;
        },
        {}
      );

      await Promise.all(
        fcmSubs.map(async (sub) => {
          // Deduplicate when Socket.IO is already actively delivering to this Flutter foreground device
          if (
            SocketService.isUserDeviceForeground({
              userId: sub.userId,
              deviceId: sub.deviceId,
              clientType: 'flutter'
            })
          ) {
            fcmSkippedOnline += 1;
            return;
          }

          if (!messaging) {
            return;
          }

          try {
            const isGatePassRing =
              notificationPayload.isGatePassRing === true ||
              notificationPayload.type === 'GATE_ARRIVAL' ||
              notificationPayload.type === 'GATE_RING' ||
              notificationPayload.event === 'newGatePassRequest';
            const channelId = isGatePassRing ? 'gate_pass_ring' : 'bee_general_alerts';

            await messaging.send({
              token: sub.fcmToken,
              notification: {
                title: String(notificationPayload.title || 'Gate Pass Notification'),
                body: String(notificationPayload.body || '')
              },
              data: {
                ...stringData,
                channelId,
                isGatePassRing: isGatePassRing ? 'true' : 'false'
              },
              android: {
                priority: 'high',
                ttl: 180000,
                notification: {
                  channelId,
                  clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                  priority: isGatePassRing ? 'max' : 'high',
                  visibility: 'public',
                  defaultSound: !isGatePassRing,
                  ...(isGatePassRing
                    ? {
                        sound: 'gate_ring',
                        defaultVibrateTimings: false,
                        vibrateTimingsMillis: [0, 380, 140, 380, 140, 380]
                      }
                    : {})
                }
              },
              apns: {
                headers: { 'apns-priority': '10' },
                payload: { aps: { sound: 'default' } }
              }
            });
            fcmSent += 1;
          } catch (err) {
            failed += 1;
            const code = err?.code || '';
            if (
              code === 'messaging/registration-token-not-registered' ||
              code === 'messaging/invalid-registration-token'
            ) {
              await PushSubscription.deleteOne({ _id: sub._id }).catch(() => {});
            }
          }
        })
      );
    }

    return { sent, failed, fcmSent, fcmSkippedOnline };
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
      event: 'newGatePassRequest',
      isGatePassRing: true,
      route: '/gate-pass/approval',
      deepLink: `beeproperty://gate-pass/approval/${accessRequest.publicId}`,
      requestId: accessRequest.publicId,
      title: isRing ? `Security Ring: ${visitorName}` : `Visitor at ${gate}: ${visitorName}`,
      body: `${visitorName}${company} is waiting at ${gate} for ${flatLabel}. Tap Allow or Deny.`,
      tag: `bee-gate-${accessRequest.publicId}`,
      url: '/visitors',
      visitorName,
      visitorPhone: accessRequest.visitor?.phone || '',
      visitorCategory: accessRequest.visitor?.category || 'VISITOR',
      organization: accessRequest.visitor?.organization || '',
      purpose: accessRequest.visitor?.purpose || '',
      vehicleNumber: accessRequest.visitor?.vehicleNumber || '',
      propertyId,
      apartmentName: accessRequest.apartmentName || '',
      flatNumber,
      gate,
      ringCount: String(accessRequest.ringCount || 0),
      isRing: String(Boolean(isRing)),
      actions: [
        { action: 'approve', title: 'Allow Entry' },
        { action: 'reject', title: 'Deny' }
      ]
    });
  }

  static async notifyResidentEvent({
    propertyId = '',
    householdId = '',
    flatNumber = '',
    userId = '',
    title = 'Bee Residence Update',
    body = '',
    type = 'GENERAL_ALERT',
    event = 'notification:new',
    route = '/notifications',
    url = '/notifications',
    tag = '',
    isGatePassRing = false,
    category = 'Community',
    data = {}
  } = {}) {
    const cleanProp = String(propertyId || '').trim();
    const cleanFlat = String(flatNumber || '').trim();
    const cleanHh = String(householdId || '').trim();
    const cleanUid = String(userId || '').trim();

    const orTarget = [];
    if (cleanFlat) {
      orTarget.push({ flatNumber: new RegExp(`^${cleanFlat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    }
    if (cleanHh) orTarget.push({ householdId: cleanHh });
    if (cleanUid) orTarget.push({ userId: cleanUid });

    const filter = { portal: 'RESIDENCE' };
    if (cleanProp && cleanProp !== 'PROP-SECURITY-01') {
      filter.propertyId = cleanProp;
    }
    if (orTarget.length > 0) {
      filter.$or = orTarget;
    }

    let subs = await PushSubscription.find(filter).lean();
    if (subs.length === 0 && cleanProp) {
      subs = await PushSubscription.find({ portal: 'RESIDENCE', propertyId: cleanProp }).lean();
    }

    return this.sendToSubscriptions(subs, {
      ...data,
      type,
      event,
      isGatePassRing: Boolean(isGatePassRing),
      category,
      route,
      url,
      title,
      body,
      tag: tag || `bee-res-${Date.now()}`
    });
  }

  static async notifyResidentMovement(eventType, pass) {
    if (!pass) return { sent: 0, failed: 0 };
    const isIn = eventType === 'gatePassCheckedIn';
    const visitorName = pass.visitor?.name || 'Visitor';
    const gate = pass.accessGate || 'Main Gate';
    return this.notifyResidentEvent({
      propertyId: pass.propertyId || '',
      householdId: pass.householdId || '',
      flatNumber: pass.flatNumber || '',
      userId: pass.issuedBy || '',
      type: isIn ? 'GATE_CHECKED_IN' : 'GATE_CHECKED_OUT',
      event: eventType,
      route: '/visitors',
      url: '/visitors',
      tag: `bee-move-${pass.publicId || ''}-${isIn ? 'in' : 'out'}`,
      isGatePassRing: false,
      category: 'Visitors',
      title: isIn ? `Visitor Entered: ${visitorName}` : `Visitor Exited: ${visitorName}`,
      body: isIn
        ? `${visitorName} checked in at ${gate}.`
        : `${visitorName} checked out via ${gate}.`,
      data: {
        passPublicId: pass.publicId || '',
        flatNumber: pass.flatNumber || '',
        gate
      }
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
      event: isApproved ? 'gatePassApproved' : 'gatePassRejected',
      route: '/security/gate-passes',
      deepLink: `beeproperty://security/gate-passes/${accessRequest.publicId}`,
      decision: isApproved ? 'APPROVED' : 'REJECTED',
      requestId: accessRequest.publicId,
      passPublicId: issuedPass?.publicId || '',
      propertyId,
      flatNumber: accessRequest.flatNumber || '',
      visitorName,
      gate: accessRequest.accessGate || 'Main Gate',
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
