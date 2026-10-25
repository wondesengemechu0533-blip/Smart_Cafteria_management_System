const assert = require('assert');
const Order = require('../src/models/Order');
const User = require('../src/models/User');
const { getMyOrders } = require('../src/controllers/order.controller');

const storedOrders = [
  { orderId: 'ET-1001', status: 'completed', orderStatus: 'COMPLETED' },
  { orderId: 'ET-1002', status: 'cancelled', orderStatus: 'CANCELLED' },
  { orderId: 'ET-1003', status: 'pending', orderStatus: 'PENDING' },
  { orderId: 'ET-1004', status: 'REFUNDED', orderStatus: 'REFUNDED' },
];

function response() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

async function run() {
  const originalFind = Order.find;
  const originalDistinct = Order.distinct;
  const originalUserFind = User.find;
  let query;

  Order.find = (filter) => {
    query = filter;
    return {
      sort() {
        return Promise.resolve(
          storedOrders.map((order) => ({
            ...order,
            getSummary() {
              return { orderId: this.orderId, status: this.status, orderStatus: this.orderStatus };
            },
          }))
        );
      },
    };
  };
  Order.distinct = async () => [];

  try {
    const res = response();
    await getMyOrders({ user: { id: 'customer-123' }, query: {} }, res);

    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(query, { userId: 'customer-123' });
    assert.strictEqual(res.body.scope, 'all');
    assert.deepStrictEqual(
      res.body.orders.map((order) => order.orderId),
      ['ET-1001', 'ET-1002', 'ET-1003', 'ET-1004']
    );

    console.log('PASS customer history defaults to all MongoDB orders for the authenticated user');

    const legacyOrders = [
      { orderId: 'ET-1005', userId: 'customer-123', customerPhone: '0912345678' },
      { orderId: 'ET-1006', userId: 'deleted-owner', customerPhone: '0912345678' },
      { orderId: 'ET-1007', userId: 'active-owner', customerPhone: '0912345678' },
    ];
    Order.distinct = async () => ['deleted-owner', 'active-owner'];
    User.find = () => ({
      select() {
        return {
          lean: async () => [{ _id: 'active-owner' }],
        };
      },
    });
    Order.find = (filter) => {
      query = filter;
      const [currentOwner, orphanOwner] = filter.$or;
      const rows = legacyOrders.filter((order) =>
        String(order.userId) === String(currentOwner.userId) ||
        (orphanOwner.userId.$in.includes(order.userId) && order.customerPhone === orphanOwner.customerPhone)
      );
      return {
        sort() {
          return Promise.resolve(rows.map((order) => ({
            ...order,
            getSummary() {
              return { orderId: this.orderId };
            },
          })));
        },
      };
    };

    const legacyRes = response();
    await getMyOrders({
      user: { id: 'customer-123', phone: '0912345678' },
      query: {},
    }, legacyRes);

    assert.deepStrictEqual(
      legacyRes.body.orders.map((order) => order.orderId),
      ['ET-1005', 'ET-1006']
    );
    assert.ok(query.$or[1].userId.$in.includes('deleted-owner'));
    assert.ok(!query.$or[1].userId.$in.includes('active-owner'));
    assert.strictEqual(query.$or[1].customerPhone, '0912345678');

    console.log('PASS restores phone-matched orders only when their former owner account is missing');
  } finally {
    Order.find = originalFind;
    Order.distinct = originalDistinct;
    User.find = originalUserFind;
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
