const jwt = require('jsonwebtoken');
const { logger } = require('../utils/logger');
const { initSocket } = require('../utils/socket');
const { normalizeRole } = require('../config/roles');
const { registerOrderHandlers } = require('./order.socket');
const { registerNotificationHandlers } = require('./notification.socket');

const COURIER_DISCONNECT_GRACE_MS = 60 * 1000;
const courierDisconnectTimers = new Map();

const setupSocketIO = (io) => {
  // Store Socket.io instance
  initSocket(io);

  // JWT middleware to populate socket.user for room-based notifications
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) {
      logger.warn('Socket connection without token');
      return next();
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.user = decoded;
      next();
    } catch (err) {
      logger.warn('Socket invalid token', { error: err.message });
      next();
    }
  });

  io.on('connection', (socket) => {
    logger.info('Socket client connected', {
      socketId: socket.id,
      userId: socket.user?.id,
      role: socket.user?.role,
    });

    // Auto-join role-based rooms (role from the verified JWT, normalized so
    // aliases like kitchen_staff / delivery_staff match the canonical sets).
    const role = socket.user ? normalizeRole(socket.user.role) : '';
    const courierId = role === 'delivery' && socket.user?.id
      ? String(socket.user.id)
      : null;
    if (courierId && courierDisconnectTimers.has(courierId)) {
      clearTimeout(courierDisconnectTimers.get(courierId));
      courierDisconnectTimers.delete(courierId);
    }
    if (['kitchen', 'admin', 'system_admin', 'cafeteria_admin', 'manager'].includes(role)) {
      socket.join('kitchen');
    }
    if (['admin', 'system_admin', 'cafeteria_admin', 'manager'].includes(role)) {
      socket.join('admin');
      // Management dashboards consume the shared delivery lifecycle stream.
      // Join once here rather than opening extra browser sockets that each
      // issue their own join:delivery request.
      socket.join('delivery');
    }
    if (role === 'delivery') {
      socket.join('delivery');
    }
    // Personal courier room `delivery:<deliveryStaffId>`: assignment and
    // lifecycle frames for THIS rider only, so private order/customer payloads
    // never ride a broadcast. The id comes from the verified JWT - the client
    // cannot join anyone else's room.
    if (role === 'delivery' && socket.user?.id) {
      socket.join(`delivery:${socket.user.id}`);
    }

    registerOrderHandlers(io, socket);
    registerNotificationHandlers(io, socket);

    socket.on('disconnect', (reason) => {
      logger.info('Socket client disconnected', {
        socketId: socket.id,
        reason,
      });
      if (courierId) {
        if (courierDisconnectTimers.has(courierId)) {
          clearTimeout(courierDisconnectTimers.get(courierId));
        }
        const timer = setTimeout(async () => {
          if (courierDisconnectTimers.get(courierId) !== timer) return;
          courierDisconnectTimers.delete(courierId);
          try {
            const remainingSockets = await io.in(`delivery:${courierId}`).fetchSockets();
            if (remainingSockets.length) return;
            const { markCourierUnavailable } = require('../controllers/delivery.controller');
            await markCourierUnavailable(courierId);
            logger.warn('Delivery courier marked offline after disconnect grace period', { userId: courierId });
          } catch (error) {
            logger.error('Could not process delivery courier disconnect', {
              userId: courierId,
              error: error.message,
            });
          }
        }, COURIER_DISCONNECT_GRACE_MS);
        if (typeof timer.unref === 'function') timer.unref();
        courierDisconnectTimers.set(courierId, timer);
      }
    });
  });

  return io;
};

module.exports = { setupSocketIO };
