const express = require('express');
const router = express.Router();
const authenticate = require('../../middleware/authenticate.middleware');
const asyncHandler = require('../../utils/async-handler');
const { sendSuccess } = require('../../utils/response');
const PushService = require('../../services/push.service');

router.get(
  '/vapid-public-key',
  asyncHandler(async (req, res) => {
    const data = await PushService.getPublicKey();
    return sendSuccess(res, data, 200);
  })
);

router.post(
  '/subscribe',
  authenticate,
  asyncHandler(async (req, res) => {
    const doc = await PushService.subscribe(
      { ...req.body, userAgent: req.headers['user-agent'] || '' },
      req.user
    );
    return sendSuccess(res, { subscribed: true, id: doc._id, portal: doc.portal }, 200);
  })
);

router.post(
  '/unsubscribe',
  authenticate,
  asyncHandler(async (req, res) => {
    await PushService.unsubscribe(req.body?.endpoint);
    return sendSuccess(res, { unsubscribed: true }, 200);
  })
);

router.post(
  '/fcm/register',
  authenticate,
  asyncHandler(async (req, res) => {
    const doc = await PushService.registerFcmDevice(
      { ...req.body, userAgent: req.headers['user-agent'] || '' },
      req.user
    );
    return sendSuccess(
      res,
      { registered: true, id: doc._id, portal: doc.portal, channel: doc.channel, platform: doc.platform },
      200
    );
  })
);

router.post(
  '/fcm/unregister',
  authenticate,
  asyncHandler(async (req, res) => {
    await PushService.unregisterFcmDevice(req.body || {}, req.user);
    return sendSuccess(res, { unregistered: true }, 200);
  })
);

router.post(
  '/test',
  authenticate,
  asyncHandler(async (req, res) => {
    const endpoint = req.body?.endpoint;
    const PushSubscription = require('../../models/PushSubscription.model');
    const subs = endpoint
      ? await PushSubscription.find({ endpoint: String(endpoint) }).lean()
      : await PushSubscription.find({ userId: String(req.user.userId || req.user.id || '') }).lean();
    const result = await PushService.sendToSubscriptions(subs, {
      type: 'PUSH_TEST',
      title: 'Bee Property Push Active',
      body: 'Background gate pass alerts are active on this device.',
      tag: `bee-push-test-${Date.now()}`,
      url: '/'
    });
    return sendSuccess(res, result, 200);
  })
);

module.exports = router;
