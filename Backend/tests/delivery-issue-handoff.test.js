const assert = require('assert');

const Delivery = require('../src/models/Delivery');
const DeliveryIssue = require('../src/models/DeliveryIssue');
const { serializeOrders } = require('../src/controllers/delivery.controller')._internal;

function query(value) {
  const result = {
    select() {
      return result;
    },
    sort() {
      return result;
    },
    lean() {
      return result;
    },
    then(resolve, reject) {
      return Promise.resolve(value).then(resolve, reject);
    },
  };
  return result;
}

async function run() {
  const originalDeliveryFind = Delivery.find;
  const originalIssueFind = DeliveryIssue.find;
  const order = {
    _id: 'order-1',
    orderId: 'ORD-1001',
    userId: 'customer-1',
    customerName: 'Customer',
    customerPhone: '0911000000',
    orderType: 'delivery',
    items: [],
    deliveryInfo: {},
    deliveryStaffAssigned: { _id: 'relief-courier', name: 'Relief Courier', phone: '' },
    orderStatus: 'OUT_FOR_DELIVERY',
  };
  const delivery = {
    _id: 'delivery-1',
    order: order._id,
    status: 'OUT_FOR_DELIVERY',
    deliveryPerson: 'relief-courier',
    onHold: false,
    openIssueCount: 1,
    destination: { address: 'Bole', latitude: 9.02, longitude: 38.75 },
  };
  const issue = {
    _id: 'issue-1',
    delivery: delivery._id,
    issueType: 'VEHICLE_PROBLEM',
    description: 'The previous courier reported a flat tire.',
    status: 'OPEN',
    reportedAt: new Date('2026-10-25T10:00:00Z'),
  };

  try {
    Delivery.find = () => query([delivery]);
    DeliveryIssue.find = () => query([issue]);

    const staffRows = await serializeOrders([order], 'order status', true);
    assert.deepStrictEqual(staffRows[0].deliveryIssue, {
      id: 'issue-1',
      issueType: 'VEHICLE_PROBLEM',
      description: 'The previous courier reported a flat tire.',
      status: 'OPEN',
      reportedAt: issue.reportedAt,
      deliveryOnHold: false,
    });
    assert.strictEqual(staffRows[0].openIssueCount, 1);

    const ordinaryRows = await serializeOrders([order], 'order status');
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(ordinaryRows[0], 'deliveryIssue'),
      false,
      'issue details must only be attached to staff delivery lists'
    );
  } finally {
    Delivery.find = originalDeliveryFind;
    DeliveryIssue.find = originalIssueFind;
  }
}

run()
  .then(() => {
    console.log('PASS: a reassigned courier receives the open delivery problem summary');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
