const assert = require('assert');
const jwt = require('jsonwebtoken');
const { setupSocketIO } = require('../src/socket');

function createSocket(token) {
  return {
    id: `socket-${Math.random().toString(36).slice(2)}`,
    handshake: { auth: { token } },
    rooms: new Set(),
    handlers: new Map(),
    join(room) {
      this.rooms.add(room);
    },
    leave(room) {
      this.rooms.delete(room);
    },
    on(eventName, handler) {
      this.handlers.set(eventName, handler);
    },
  };
}

function connectSocket(server, token) {
  const socket = createSocket(token);
  return new Promise((resolve, reject) => {
    server.middleware(socket, (error) => {
      if (error) return reject(error);
      server.connectionHandler(socket);
      resolve(socket);
    });
  });
}

(async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'socket-room-membership-test-secret';
  try {
    const server = {
      middleware: null,
      connectionHandler: null,
      use(handler) {
        this.middleware = handler;
      },
      on(eventName, handler) {
        if (eventName === 'connection') this.connectionHandler = handler;
      },
    };
    setupSocketIO(server);

    const tokenFor = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET);
    const manager = await connectSocket(server, tokenFor('manager-1', 'manager'));
    const delivery = await connectSocket(server, tokenFor('delivery-1', 'delivery'));
    const customer = await connectSocket(server, tokenFor('customer-1', 'customer'));

    assert.ok(manager.rooms.has('admin'), 'manager did not join admin event room');
    assert.ok(manager.rooms.has('delivery'), 'manager dashboard did not join shared delivery events room');
    assert.ok(delivery.rooms.has('delivery'), 'delivery staff did not join delivery room');
    assert.ok(delivery.rooms.has('delivery:delivery-1'), 'delivery staff did not join their private delivery room');
    assert.ok(!customer.rooms.has('delivery'), 'customer was incorrectly added to the delivery room');
    assert.ok(customer.rooms.has('user:customer-1'), 'customer did not join their private notification room');

    console.log('PASS Socket.IO assigns role-appropriate rooms without exposing delivery events to customers');
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
