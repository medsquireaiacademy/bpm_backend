const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const { JWT_SECRET, CORS_ORIGIN } = require('../config/env');
const { ROLES, normalizeRole } = require('../config/constants');

let ioInstance = null;

// Track connected sockets & active foreground clients for presence/FCM deduplication
// Map<socketId, { userId, portal, role, clientType, deviceId, appState, propertyId, householdId, flatNumber }>
const activeSockets = new Map();

function normalizeUserClaims(decoded = {}) {
  const rawRole =
    decoded.role ||
    decoded['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] ||
    '';
  return {
    ...decoded,
    userId: String(decoded.userId || decoded.id || decoded.sub || ''),
    rawRole,
    role: normalizeRole(rawRole),
    propertyId: String(decoded.propertyId || '').trim(),
    householdId: String(decoded.householdId || '').trim(),
    flatNumber: String(decoded.flatNumber || '').trim()
  };
}

function buildResidentRooms({ propertyId = '', householdId = '', flatNumber = '' }) {
  const rooms = new Set();
  const prop = String(propertyId || '').trim();
  const hh = String(householdId || '').trim();
  const flat = String(flatNumber || '').trim().toLowerCase();

  if (prop && prop !== 'PROP-SECURITY-01') {
    if (hh) rooms.add(`resident:prop:${prop}:hh:${hh}`);
    if (flat) rooms.add(`resident:prop:${prop}:flat:${flat}`);
  } else {
    if (hh) rooms.add(`resident:hh:${hh}`);
    if (flat) rooms.add(`resident:flat:${flat}`);
  }

  return Array.from(rooms);
}

function buildSecurityRooms(user = {}) {
  const rooms = new Set();
  const prop = String(user.propertyId || '').trim();
  if (!prop || prop === '1' || prop === 'PROP-SECURITY-01') {
    rooms.add('security:all');
  } else {
    rooms.add(`security:prop:${prop}`);
  }
  return Array.from(rooms);
}

function resolvePortalForRole(role = '') {
  if (role === ROLES.RESIDENT) return 'RESIDENCE';
  if (
    [ROLES.SECURITY_GUARD, ROLES.SECURITY_SUPERVISOR, ROLES.SECURITY_ADMIN].includes(role)
  ) {
    return 'SECURITY';
  }
  return role || 'UNKNOWN';
}

function serializeRequest(accessRequest) {
  if (!accessRequest) return null;
  const plain = typeof accessRequest.toObject === 'function' ? accessRequest.toObject() : { ...accessRequest };
  return {
    _id: plain._id,
    id: plain.publicId || String(plain._id || ''),
    publicId: plain.publicId,
    requestType: plain.requestType,
    source: plain.source,
    propertyId: plain.propertyId,
    householdId: plain.householdId,
    apartmentName: plain.apartmentName || '',
    blockName: plain.blockName || '',
    floorName: plain.floorName || '',
    flatNumber: plain.flatNumber || '',
    residentName: plain.residentName || '',
    residentPhone: plain.residentPhone || '',
    requestedBy: plain.requestedBy || {},
    visitor: plain.visitor || {},
    accessGate: plain.accessGate || 'Main Gate',
    approval: plain.approval || {},
    status: plain.status,
    ringCount: Number(plain.ringCount || 0),
    lastRingAt: plain.lastRingAt || null,
    issuedPassId: plain.issuedPassId || null,
    validFrom: plain.validFrom,
    validUntil: plain.validUntil,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt
  };
}

function serializePass(issuedPass) {
  if (!issuedPass) return null;
  const plain = typeof issuedPass.toObject === 'function' ? issuedPass.toObject() : { ...issuedPass };
  delete plain.tokenHash;
  delete plain.otpHash;
  return plain;
}

class SocketService {
  static init(httpServer) {
    if (ioInstance) return ioInstance;

    ioInstance = new Server(httpServer, {
      cors: {
        origin: CORS_ORIGIN === '*' ? '*' : CORS_ORIGIN,
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
        credentials: true
      },
      pingTimeout: 20000,
      pingInterval: 25000,
      transports: ['websocket', 'polling']
    });

    ioInstance.use((socket, next) => {
      try {
        const authToken = socket.handshake.auth?.token;
        const headerAuth = socket.handshake.headers?.authorization;
        const queryToken = socket.handshake.query?.token;

        let rawToken = '';
        if (typeof authToken === 'string' && authToken.trim()) {
          rawToken = authToken.replace(/^Bearer\s+/i, '').trim();
        } else if (typeof headerAuth === 'string' && headerAuth.startsWith('Bearer ')) {
          rawToken = headerAuth.slice(7).trim();
        } else if (typeof queryToken === 'string' && queryToken.trim()) {
          rawToken = queryToken.replace(/^Bearer\s+/i, '').trim();
        }

        if (!rawToken) {
          return next(new Error('UNAUTHENTICATED: JWT token is required for Socket.IO connection.'));
        }

        const decoded = jwt.verify(rawToken, JWT_SECRET);
        const user = normalizeUserClaims(decoded);
        if (!user.userId) {
          return next(new Error('INVALID_TOKEN: Missing userId claim in JWT.'));
        }

        socket.user = user;
        socket.clientMeta = {
          clientType: String(socket.handshake.auth?.clientType || 'web').toLowerCase(),
          deviceId: String(socket.handshake.auth?.deviceId || '').trim(),
          appState: String(socket.handshake.auth?.appState || 'foreground').toLowerCase()
        };
        return next();
      } catch (err) {
        return next(new Error(`UNAUTHORIZED: ${err?.message || 'Invalid JWT token'}`));
      }
    });

    ioInstance.on('connection', (socket) => {
      const user = socket.user;
      const portal = resolvePortalForRole(user.role);

      // Personal authenticated room
      socket.join(`user:${user.userId}`);

      const joinedRooms = [`user:${user.userId}`];

      // Strictly isolate residents to their own property/household/flat room(s)
      if (user.role === ROLES.RESIDENT) {
        const resRooms = buildResidentRooms(user);
        resRooms.forEach((room) => {
          socket.join(room);
          joinedRooms.push(room);
        });
      }

      // Security personnel & admin rooms
      if (
        [
          ROLES.SECURITY_GUARD,
          ROLES.SECURITY_SUPERVISOR,
          ROLES.SECURITY_ADMIN,
          ROLES.SUPER_ADMIN
        ].includes(user.role)
      ) {
        const secRooms = buildSecurityRooms(user);
        secRooms.forEach((room) => {
          socket.join(room);
          joinedRooms.push(room);
        });
      }

      activeSockets.set(socket.id, {
        userId: user.userId,
        portal,
        role: user.role,
        clientType: socket.clientMeta.clientType,
        deviceId: socket.clientMeta.deviceId,
        appState: socket.clientMeta.appState,
        propertyId: user.propertyId,
        householdId: user.householdId,
        flatNumber: user.flatNumber
      });

      // Allow Flutter mobile client to update foreground/background lifecycle state cleanly
      socket.on('app:state', (payload = {}) => {
        const current = activeSockets.get(socket.id);
        if (!current) return;
        const nextState = String(payload.state || payload.appState || 'foreground').toLowerCase();
        current.appState = nextState === 'background' ? 'background' : 'foreground';
        if (payload.deviceId) {
          current.deviceId = String(payload.deviceId).trim();
        }
      });

      socket.emit('socket:ready', {
        userId: user.userId,
        role: user.role,
        portal,
        rooms: joinedRooms
      });

      socket.on('disconnect', () => {
        activeSockets.delete(socket.id);
      });
    });

    return ioInstance;
  }

  static getIO() {
    return ioInstance;
  }

  static isUserDeviceForeground({ userId, deviceId = '', clientType = 'flutter' } = {}) {
    const targetUid = String(userId || '').trim();
    const targetDev = String(deviceId || '').trim();
    if (!targetUid) return false;

    for (const meta of activeSockets.values()) {
      if (meta.userId !== targetUid) continue;
      if (meta.appState !== 'foreground') continue;
      if (targetDev && meta.deviceId && meta.deviceId === targetDev) {
        return true;
      }
      if (clientType === 'flutter' && (meta.clientType === 'flutter' || meta.clientType === 'mobile')) {
        return true;
      }
      if (!clientType || meta.clientType === clientType) {
        return true;
      }
    }
    return false;
  }

  static emitNewGatePassRequest(accessRequest, { isRing = false } = {}) {
    if (!ioInstance || !accessRequest) return false;

    const reqObj = serializeRequest(accessRequest);
    const residentRooms = buildResidentRooms({
      propertyId: reqObj.propertyId,
      householdId: reqObj.householdId,
      flatNumber: reqObj.flatNumber
    });

    // Ensure requests created without propertyId still reach matching property-agnostic listeners only if necessary
    if (residentRooms.length === 0) return false;

    const eventPayload = {
      event: 'newGatePassRequest',
      isRing: Boolean(isRing),
      requestId: reqObj.publicId,
      publicId: reqObj.publicId,
      propertyId: reqObj.propertyId,
      householdId: reqObj.householdId || '',
      flatNumber: reqObj.flatNumber || '',
      apartmentName: reqObj.apartmentName || '',
      blockName: reqObj.blockName || '',
      floorName: reqObj.floorName || '',
      residentName: reqObj.residentName || '',
      visitor: reqObj.visitor,
      gate: reqObj.accessGate,
      status: reqObj.status,
      ringCount: reqObj.ringCount,
      lastRingAt: reqObj.lastRingAt,
      createdAt: reqObj.createdAt,
      request: reqObj
    };

    let emitter = ioInstance;
    residentRooms.forEach((room) => {
      emitter = emitter.to(room);
    });
    emitter.emit('newGatePassRequest', eventPayload);

    // Sync Security dashboards (guards/supervisors) when a new arrival or ring is logged
    const secTargets = new Set(['security:all']);
    if (reqObj.propertyId && reqObj.propertyId !== 'PROP-SECURITY-01') {
      secTargets.add(`security:prop:${reqObj.propertyId}`);
    }
    let secEmitter = ioInstance;
    secTargets.forEach((r) => {
      secEmitter = secEmitter.to(r);
    });
    secEmitter.emit('securityGatePassCreated', eventPayload);

    return true;
  }

  static emitGatePassDecision(accessRequest, decision, issuedPass = null) {
    if (!ioInstance || !accessRequest) return false;

    const reqObj = serializeRequest(accessRequest);
    const passObj = serializePass(issuedPass);
    const isApproved = decision === 'APPROVE' || decision === 'APPROVED';
    const eventName = isApproved ? 'gatePassApproved' : 'gatePassRejected';

    const eventPayload = {
      event: eventName,
      decision: isApproved ? 'APPROVED' : 'REJECTED',
      requestId: reqObj.publicId,
      publicId: reqObj.publicId,
      passPublicId: passObj?.publicId || '',
      propertyId: reqObj.propertyId,
      householdId: reqObj.householdId || '',
      flatNumber: reqObj.flatNumber || '',
      residentName: reqObj.residentName || '',
      visitor: reqObj.visitor,
      gate: reqObj.accessGate,
      status: reqObj.status,
      reason: reqObj.approval?.reason || '',
      approverId: reqObj.approval?.approverId || '',
      approverName: reqObj.approval?.approverName || reqObj.residentName || '',
      decidedAt: reqObj.approval?.decidedAt || new Date().toISOString(),
      request: reqObj,
      issuedPass: passObj
    };

    const targetRooms = new Set(['security:all']);
    if (reqObj.propertyId && reqObj.propertyId !== 'PROP-SECURITY-01') {
      targetRooms.add(`security:prop:${reqObj.propertyId}`);
    }
    if (reqObj.requestedBy?.userId) {
      targetRooms.add(`user:${reqObj.requestedBy.userId}`);
    }
    buildResidentRooms(reqObj).forEach((room) => targetRooms.add(room));

    let emitter = ioInstance;
    targetRooms.forEach((room) => {
      emitter = emitter.to(room);
    });
    emitter.emit(eventName, eventPayload);

    return true;
  }

  static emitGatePassMovement(type, pass, event = null) {
    if (!ioInstance || !pass) return false;
    const passObj = serializePass(pass);
    const payload = {
      event: type,
      passPublicId: passObj.publicId,
      propertyId: passObj.propertyId,
      flatNumber: passObj.flatNumber || '',
      householdId: passObj.householdId || '',
      status: passObj.status,
      checkedInAt: passObj.checkedInAt || null,
      checkedOutAt: passObj.checkedOutAt || null,
      gate: event?.gateId || passObj.accessGate || 'Main Gate',
      pass: passObj
    };

    const targetRooms = new Set(['security:all']);
    if (passObj.propertyId && passObj.propertyId !== 'PROP-SECURITY-01') {
      targetRooms.add(`security:prop:${passObj.propertyId}`);
    }
    buildResidentRooms(passObj).forEach((r) => targetRooms.add(r));

    let emitter = ioInstance;
    targetRooms.forEach((r) => {
      emitter = emitter.to(r);
    });
    emitter.emit(type, payload);
    return true;
  }

  static emitResidentNotification({
    propertyId = '',
    householdId = '',
    flatNumber = '',
    userId = '',
    payload = {}
  } = {}) {
    if (!ioInstance) return false;
    const rooms = new Set(buildResidentRooms({ propertyId, householdId, flatNumber }));
    if (userId) {
      rooms.add(`user:${String(userId).trim()}`);
    }
    if (rooms.size === 0) return false;

    let emitter = ioInstance;
    rooms.forEach((r) => {
      emitter = emitter.to(r);
    });
    emitter.emit('notification:new', {
      event: 'notification:new',
      createdAt: new Date().toISOString(),
      ...payload
    });
    return true;
  }

  static async close() {
    if (!ioInstance) return;
    await new Promise((resolve) => {
      ioInstance.close(() => resolve());
    });
    activeSockets.clear();
    ioInstance = null;
  }
}

module.exports = SocketService;
