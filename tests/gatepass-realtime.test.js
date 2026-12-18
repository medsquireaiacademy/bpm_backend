const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require('socket.io-client');

const app = require('../src/app');
const SocketService = require('../src/realtime/socket.service');
const PushService = require('../src/services/push.service');
const PushSubscription = require('../src/models/PushSubscription.model');
const GatePassRequest = require('../src/models/GatePassRequest.model');
const GatePass = require('../src/models/GatePass.model');
const GateAccessEvent = require('../src/models/GateAccessEvent.model');
const AuditEvent = require('../src/models/AuditEvent.model');
const OutboxEvent = require('../src/models/OutboxEvent.model');
const { connectDatabase } = require('../src/config/database');
const { JWT_SECRET } = require('../src/config/env');

let server;
let baseUrl;

const createdRequestIds = [];
const createdPassIds = [];
const createdFcmTokens = [];

const signToken = (claims) => jwt.sign(claims, JWT_SECRET, { expiresIn: '1h' });

function connectSocket(token, extraAuth = {}) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      auth: { token, ...extraAuth },
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 200
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket connect timeout'));
    }, 5000);

    socket.once('socket:ready', (meta) => {
      clearTimeout(timer);
      resolve({ socket, meta });
    });
    socket.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForEvent(socket, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event "${eventName}"`));
    }, timeoutMs);
    const handler = (payload) => {
      clearTimeout(t);
      resolve(payload);
    };
    socket.once(eventName, handler);
  });
}

test.before(async () => {
  await connectDatabase();
  server = http.createServer(app);
  SocketService.init(server);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (createdRequestIds.length > 0) {
    await GatePassRequest.deleteMany({ publicId: { $in: createdRequestIds } });
    await AuditEvent.deleteMany({ aggregateId: { $in: createdRequestIds } });
    await OutboxEvent.deleteMany({ aggregateId: { $in: createdRequestIds } });
  }
  if (createdPassIds.length > 0) {
    await GatePass.deleteMany({ publicId: { $in: createdPassIds } });
    await GateAccessEvent.deleteMany({ passPublicId: { $in: createdPassIds } });
  }
  if (createdFcmTokens.length > 0) {
    await PushSubscription.deleteMany({ fcmToken: { $in: createdFcmTokens } });
  }
  await SocketService.close();
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await mongoose.connection.close(false);
});

test('Socket.IO rejects unauthenticated or invalid JWT connections', async () => {
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const s = ioClient(baseUrl, { transports: ['websocket'], reconnection: false });
        s.once('connect', () => {
          s.disconnect();
          resolve();
        });
        s.once('connect_error', (err) => {
          s.disconnect();
          reject(err);
        });
      }),
    /UNAUTHENTICATED|JWT/i
  );

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const s = ioClient(baseUrl, {
          auth: { token: 'invalid.jwt.token' },
          transports: ['websocket'],
          reconnection: false
        });
        s.once('connect', () => {
          s.disconnect();
          resolve();
        });
        s.once('connect_error', (err) => {
          s.disconnect();
          reject(err);
        });
      }),
    /UNAUTHORIZED/i
  );
});

test('Gate Pass real-time flow: Guard -> intended Resident -> Approval -> multiple Security users + room isolation', async () => {
  const guard1Token = signToken({
    userId: 'TEST-GUARD-1',
    name: 'Guard One',
    role: 'SECURITY_GUARD',
    propertyId: '6'
  });
  const guard2Token = signToken({
    userId: 'TEST-GUARD-2',
    name: 'Guard Two',
    role: 'SECURITY_SUPERVISOR',
    propertyId: '6'
  });
  const res101Token = signToken({
    userId: 'TEST-RES-101',
    name: 'Resident 101',
    role: 'RESIDENT',
    propertyId: '6',
    householdId: 'flat-test-101',
    flatNumber: 'T101'
  });
  const res102Token = signToken({
    userId: 'TEST-RES-102',
    name: 'Resident 102',
    role: 'RESIDENT',
    propertyId: '6',
    householdId: 'flat-test-102',
    flatNumber: 'T102'
  });

  const [{ socket: g1 }, { socket: g2 }, { socket: r101 }, { socket: r102 }] = await Promise.all([
    connectSocket(guard1Token),
    connectSocket(guard2Token),
    connectSocket(res101Token),
    connectSocket(res102Token)
  ]);

  let wrongFlatReceived = false;
  r102.on('newGatePassRequest', () => {
    wrongFlatReceived = true;
  });

  try {
    const reqPromise101 = waitForEvent(r101, 'newGatePassRequest');

    // Guard 1 raises gate pass for Flat T101
    const createRes = await fetch(`${baseUrl}/api/v1/security/access-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guard1Token}`
      },
      body: JSON.stringify({
        propertyId: '6',
        householdId: 'flat-test-101',
        flatNumber: 'T101',
        residentName: 'Resident 101',
        visitorName: 'Ramesh Delivery',
        phone: '9876543211',
        purpose: 'Package Delivery',
        category: 'DELIVERY'
      })
    });
    assert.equal(createRes.status, 201);
    const createBody = await createRes.json();
    const requestId = createBody.data.publicId;
    createdRequestIds.push(requestId);

    // Scenario 1: Resident 101 receives newGatePassRequest immediately
    const reqEvent = await reqPromise101;
    assert.equal(reqEvent.requestId, requestId);
    assert.equal(reqEvent.visitor.name, 'Ramesh Delivery');

    // Scenario 8: Resident 102 did NOT receive Resident 101's notification
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(wrongFlatReceived, false);

    // Scenario 8 (auth): Resident 102 cannot approve Resident 101's request
    const unauthDecision = await fetch(
      `${baseUrl}/api/v1/security/resident/access-requests/${requestId}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${res102Token}`
        },
        body: JSON.stringify({ decision: 'APPROVE' })
      }
    );
    assert.equal(unauthDecision.status, 403);

    // Scenario 2 & 9: Resident 101 approves -> BOTH Guard 1 & Supervisor 2 receive gatePassApproved immediately
    const g1ApprovedPromise = waitForEvent(g1, 'gatePassApproved');
    const g2ApprovedPromise = waitForEvent(g2, 'gatePassApproved');

    const approveRes = await fetch(
      `${baseUrl}/api/v1/security/resident/access-requests/${requestId}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${res101Token}`
        },
        body: JSON.stringify({ decision: 'APPROVE' })
      }
    );
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    if (approveBody.data?.issuedPass?.publicId) {
      createdPassIds.push(approveBody.data.issuedPass.publicId);
    }

    const [g1Evt, g2Evt] = await Promise.all([g1ApprovedPromise, g2ApprovedPromise]);
    assert.equal(g1Evt.requestId, requestId);
    assert.equal(g1Evt.decision, 'APPROVED');
    assert.equal(g2Evt.requestId, requestId);
    assert.equal(g2Evt.decision, 'APPROVED');

    // Scenario 3: New arrival rejected -> BOTH Guard 1 & Guard 2 receive gatePassRejected immediately
    const createRes2 = await fetch(`${baseUrl}/api/v1/security/access-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guard1Token}`
      },
      body: JSON.stringify({
        propertyId: '6',
        householdId: 'flat-test-101',
        flatNumber: 'T101',
        residentName: 'Resident 101',
        visitorName: 'Unknown Person',
        phone: '9876500000',
        purpose: 'Sales Visit'
      })
    });
    assert.equal(createRes2.status, 201);
    const rejReqId = (await createRes2.json()).data.publicId;
    createdRequestIds.push(rejReqId);

    const g1RejPromise = waitForEvent(g1, 'gatePassRejected');
    const g2RejPromise = waitForEvent(g2, 'gatePassRejected');

    const rejRes = await fetch(
      `${baseUrl}/api/v1/security/resident/access-requests/${rejReqId}/decision`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${res101Token}`
        },
        body: JSON.stringify({ decision: 'REJECT', reason: 'Not expected' })
      }
    );
    assert.equal(rejRes.status, 200);

    const [g1Rej, g2Rej] = await Promise.all([g1RejPromise, g2RejPromise]);
    assert.equal(g1Rej.requestId, rejReqId);
    assert.equal(g1Rej.decision, 'REJECTED');
    assert.equal(g2Rej.requestId, rejReqId);
    assert.equal(g2Rej.decision, 'REJECTED');
  } finally {
    g1.disconnect();
    g2.disconnect();
    r101.disconnect();
    r102.disconnect();
  }
});

test('FCM device registration, foreground Socket.IO deduplication, background fallback, and reconnect recovery', async () => {
  const resToken = signToken({
    userId: 'TEST-FLUTTER-RES-1',
    name: 'Flutter Resident',
    role: 'RESIDENT',
    propertyId: '6',
    householdId: 'flat-test-fcm',
    flatNumber: 'F101'
  });
  const guardToken = signToken({
    userId: 'TEST-GUARD-FCM',
    name: 'Guard FCM',
    role: 'SECURITY_GUARD',
    propertyId: '6'
  });

  const fcmToken = `test_fcm_token_${Date.now()}`;
  createdFcmTokens.push(fcmToken);

  // Register Android Flutter FCM token via API
  const regRes = await fetch(`${baseUrl}/api/v1/push/fcm/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${resToken}`
    },
    body: JSON.stringify({
      fcmToken,
      platform: 'android',
      deviceId: 'android-dev-01',
      portal: 'RESIDENCE',
      propertyId: '6',
      householdId: 'flat-test-fcm',
      flatNumber: 'F101'
    })
  });
  assert.equal(regRes.status, 200);
  const regBody = await regRes.json();
  assert.equal(regBody.data.channel, 'FCM');
  assert.equal(regBody.data.platform, 'android');

  // Connect Flutter client in foreground via Socket.IO
  const { socket: flutterSocket } = await connectSocket(resToken, {
    clientType: 'flutter',
    deviceId: 'android-dev-01',
    appState: 'foreground'
  });

  try {
    const subDoc = await PushSubscription.findOne({ fcmToken }).lean();
    assert.ok(subDoc);

    // Foreground: FCM skipped because active Socket.IO connection is in foreground
    const fgResult = await PushService.sendToSubscriptions([subDoc], {
      title: 'Test Foreground',
      body: 'Should skip FCM'
    });
    assert.equal(fgResult.fcmSkippedOnline, 1);

    // Switch app state to background -> no longer marked foreground on socket
    flutterSocket.emit('app:state', { state: 'background', deviceId: 'android-dev-01' });
    await new Promise((r) => setTimeout(r, 100));

    const bgResult = await PushService.sendToSubscriptions([subDoc], {
      title: 'Test Background',
      body: 'Should attempt FCM (not skip as online)'
    });
    assert.equal(bgResult.fcmSkippedOnline, 0);

    // Scenario 7: Disconnect client -> Security raises pass offline -> Reconnect -> recover pending request
    flutterSocket.disconnect();
    await new Promise((r) => setTimeout(r, 100));

    const createOfflineRes = await fetch(`${baseUrl}/api/v1/security/access-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guardToken}`
      },
      body: JSON.stringify({
        propertyId: '6',
        householdId: 'flat-test-fcm',
        flatNumber: 'F101',
        residentName: 'Flutter Resident',
        visitorName: 'Offline Arrival Guest',
        phone: '9876511111'
      })
    });
    assert.equal(createOfflineRes.status, 201);
    const offlineReqId = (await createOfflineRes.json()).data.publicId;
    createdRequestIds.push(offlineReqId);

    // Reconnect and recover pending requests via existing API
    const { socket: reconnectedSocket } = await connectSocket(resToken, {
      clientType: 'flutter',
      deviceId: 'android-dev-01',
      appState: 'foreground'
    });
    reconnectedSocket.disconnect();

    const recoveryRes = await fetch(`${baseUrl}/api/v1/gate-passes/requests?limit=50`, {
      headers: { Authorization: `Bearer ${resToken}` }
    });
    assert.equal(recoveryRes.status, 200);
    const recoveryBody = await recoveryRes.json();
    const list = recoveryBody.data.items || recoveryBody.data || [];
    const matched = list.find((item) => item.publicId === offlineReqId);
    assert.ok(matched);
    assert.equal(matched.visitor?.photoUrl, undefined);

    // Dashboard summary returns counts + top 5 recent requests without photo blobs cleanly
    const t0 = Date.now();
    const dashRes = await fetch(`${baseUrl}/api/v1/gate-passes/dashboard-summary?limit=5`, {
      headers: { Authorization: `Bearer ${resToken}` }
    });
    assert.equal(dashRes.status, 200);
    const elapsedMs = Date.now() - t0;
    const dashBody = await dashRes.json();
    assert.ok(dashBody.data?.counts);
    assert.equal(typeof dashBody.data.counts.pendingVisitors, 'number');
    assert.equal(typeof dashBody.data.counts.activePasses, 'number');
    assert.equal(typeof dashBody.data.counts.activeServices, 'number');
    assert.ok(Array.isArray(dashBody.data.recentRequests));
    assert.ok(dashBody.data.recentRequests.length <= 5);
    assert.ok(elapsedMs < 2000, `dashboard-summary took ${elapsedMs}ms (>2000ms)`);
  } finally {
    flutterSocket.disconnect();
    const unregRes = await fetch(`${baseUrl}/api/v1/push/fcm/unregister`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resToken}`
      },
      body: JSON.stringify({ fcmToken })
    });
    assert.equal(unregRes.status, 200);
  }
});
