/**
 * Feedback persistence verification against a throwaway local MongoDB.
 * Run with: node Backend/verify-feedback-persistence.js
 */

const assert = require('assert');
const mongoose = require('mongoose');

const TEST_URI = 'mongodb://127.0.0.1:27017/scs_feedback_persistence_test';
if (/mongodb\+srv|:\/\/[^/]*@/.test(process.env.MONGODB_URI || '')) {
  console.error('Refusing to run: MONGODB_URI points at a remote cluster.');
  process.exit(1);
}

const User = require('./src/models/User');
const Order = require('./src/models/Order');
const Feedback = require('./src/models/Feedback');
const { validateFeedbackInput } = require('./src/validators/feedback.validator');

const auditPath = require.resolve('./src/utils/audit');
require.cache[auditPath] = {
  id: auditPath,
  filename: auditPath,
  loaded: true,
  exports: { logAction: async () => undefined },
};
const socketPath = require.resolve('./src/utils/socket');
require.cache[socketPath] = {
  id: socketPath,
  filename: socketPath,
  loaded: true,
  exports: { emitSocketEvent: () => true },
};
const feedbackController = require('./src/controllers/feedback.controller');

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (statusCode) => {
    res.statusCode = statusCode;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

function makeReq(user, body = {}, params = {}) {
  return { user, body, params, query: {}, headers: {} };
}

async function submit(user, body) {
  const res = mockRes();
  await feedbackController.submitFeedback(makeReq(user, body), res);
  return res;
}

async function list(user) {
  const res = mockRes();
  await feedbackController.getMyFeedback(makeReq(user), res);
  return res;
}

async function updateStatus(manager, feedbackId, status) {
  const res = mockRes();
  await feedbackController.updateFeedbackStatus(
    makeReq(manager, { status }, { id: String(feedbackId) }),
    res
  );
  return res;
}

async function createOrder(userId, orderId) {
  return Order.create({
    orderId,
    userId,
    customerName: 'Feedback Test Customer',
    customerPhone: '+251900000001',
    orderType: 'takeaway',
    status: 'Completed',
    orderStatus: 'COMPLETED',
    paymentMethod: 'CASH',
    paymentStatus: 'PAID',
    items: [{
      itemId: new mongoose.Types.ObjectId(),
      name: 'Test Meal',
      quantity: 1,
      price: 50,
    }],
    subtotal: 50,
    totalAmount: 50,
  });
}

async function clean(userId, orderIds) {
  await Promise.all([
    Feedback.deleteMany({ userId }),
    Order.deleteMany({ orderId: { $in: orderIds } }),
    User.deleteMany({ _id: { $in: [userId] } }),
  ]);
}

(async () => {
  let customer;
  let manager;
  const orderIds = [];
  try {
    await mongoose.connect(TEST_URI);
    await Feedback.createIndexes();

    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    customer = await User.create({
      name: 'Feedback Test Customer',
      email: `feedback-customer-${suffix}@test.invalid`,
      phone: '+251900000001',
      password: 'feedback-test-password',
      role: 'customer',
    });
    manager = await User.create({
      name: 'Feedback Test Manager',
      email: `feedback-manager-${suffix}@test.invalid`,
      phone: '+251900000002',
      password: 'feedback-test-password',
      role: 'manager',
    });
    const customerActor = { id: String(customer._id), name: customer.name, role: 'customer' };
    const managerActor = { id: String(manager._id), name: manager.name, role: 'manager' };
    const orderOneId = `FB-${suffix}-ONE`;
    const orderTwoId = `FB-${suffix}-TWO`;
    orderIds.push(orderOneId, orderTwoId);
    const orderOne = await createOrder(customer._id, orderOneId);
    await createOrder(customer._id, orderTwoId);

    assert.strictEqual(validateFeedbackInput({
      orderId: orderOneId,
      rating: 5,
      comment: 'Great meal',
      submissionKey: 'feedback-request-key-001',
    }).isValid, true, 'public order IDs must pass feedback validation');

    const first = await submit(customerActor, {
      orderId: orderOneId,
      rating: 5,
      comment: 'Excellent meal',
      category: 'Food Quality',
      submissionKey: 'feedback-request-key-001',
    });
    assert.strictEqual(first.statusCode, 201, `first save failed: ${JSON.stringify(first.body)}`);
    assert.strictEqual(first.body.feedback.orderId, orderOneId);
    assert.strictEqual(String(first.body.feedback.userId), String(customer._id));
    assert.ok(first.body.feedback.createdAt, 'saved feedback response omitted its creation timestamp');

    const storedFirst = await Feedback.findById(first.body.feedback.id);
    assert.ok(storedFirst, 'feedback was not committed to MongoDB');
    assert.strictEqual(String(storedFirst.userId), String(customer._id));
    assert.strictEqual(String(storedFirst.orderId), String(orderOne._id));
    assert.strictEqual(storedFirst.rating, 5);
    assert.strictEqual(storedFirst.comment, 'Excellent meal');
    assert.strictEqual(storedFirst.status, 'PENDING');
    assert.ok(storedFirst.createdAt instanceof Date, 'MongoDB feedback timestamp was not persisted');

    const replay = await submit(customerActor, {
      orderId: orderOneId,
      rating: 5,
      comment: 'Excellent meal',
      category: 'Food Quality',
      submissionKey: 'feedback-request-key-001',
    });
    assert.strictEqual(replay.body.success, true, 'retry did not return a success confirmation');
    assert.strictEqual(String(replay.body.feedback.id), String(first.body.feedback.id));
    assert.strictEqual(await Feedback.countDocuments({ userId: customer._id }), 1, 'retry created a duplicate');

    const concurrentPayload = {
      orderId: orderTwoId,
      rating: 4,
      comment: 'Another meal',
      submissionKey: 'feedback-request-key-002',
    };
    const concurrent = await Promise.all([
      submit(customerActor, concurrentPayload),
      submit(customerActor, concurrentPayload),
    ]);
    assert.ok(concurrent.every((res) => res.body && res.body.success), 'concurrent idempotent submissions did not both resolve');
    assert.strictEqual(
      String(concurrent[0].body.feedback.id),
      String(concurrent[1].body.feedback.id),
      'concurrent retry returned different feedback records'
    );
    assert.strictEqual(await Feedback.countDocuments({ userId: customer._id }), 2, 'concurrent retry created duplicate records');

    const statusReview = await updateStatus(managerActor, first.body.feedback.id, 'REVIEWED');
    assert.strictEqual(statusReview.statusCode, 200, `review status failed: ${JSON.stringify(statusReview.body)}`);
    let persistedList = await list(customerActor);
    let persistedFirst = persistedList.body.feedback.find((feedback) => String(feedback.id) === String(first.body.feedback.id));
    assert.ok(persistedFirst, 'reviewed feedback disappeared from the customer list');
    assert.strictEqual(persistedFirst.status, 'REVIEWED');
    assert.strictEqual(persistedFirst.comment, 'Excellent meal');
    assert.strictEqual(persistedFirst.rating, 5);

    const statusResolved = await updateStatus(managerActor, first.body.feedback.id, 'RESOLVED');
    assert.strictEqual(statusResolved.statusCode, 200, `resolve status failed: ${JSON.stringify(statusResolved.body)}`);
    persistedList = await list(customerActor);
    persistedFirst = persistedList.body.feedback.find((feedback) => String(feedback.id) === String(first.body.feedback.id));
    assert.ok(persistedFirst, 'resolved feedback disappeared from the customer list');
    assert.strictEqual(persistedFirst.status, 'RESOLVED');

    await mongoose.disconnect();
    await mongoose.connect(TEST_URI);
    persistedList = await list(customerActor);
    assert.strictEqual(persistedList.statusCode, 200);
    assert.strictEqual(persistedList.body.feedback.length, 2, 'feedback did not persist across a fresh database connection');
    assert.ok(
      persistedList.body.feedback.some((feedback) => String(feedback.id) === String(first.body.feedback.id)),
      'feedback is missing after reconnect'
    );

    const unrelatedUser = { id: new mongoose.Types.ObjectId().toString(), role: 'customer' };
    const unauthorizedOrderFeedback = await submit(unrelatedUser, {
      orderId: orderOneId,
      rating: 3,
      comment: 'Not my order',
      submissionKey: 'feedback-request-key-003',
    });
    assert.strictEqual(unauthorizedOrderFeedback.statusCode, 403, 'feedback for another customer order was allowed');

    console.log('Feedback persistence verification passed.');
    console.log('  saved customer/order/rating/comment/status/timestamp');
    console.log('  accepted public order IDs and retained records on completed orders');
    console.log('  idempotent retries and concurrent duplicate requests create one record');
    console.log('  REVIEWED and RESOLVED status changes preserve feedback visibility/content');
    console.log('  feedback remains after disconnect/reconnect');
    console.log('  unrelated customers cannot attach feedback to another customer order');
  } catch (error) {
    console.error('Feedback persistence verification failed:', error);
    process.exitCode = 1;
  } finally {
    try {
      if (mongoose.connection.readyState === 1 && customer) {
        await clean(customer._id, orderIds);
        if (manager) await User.deleteOne({ _id: manager._id });
      }
      if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    } catch (cleanupError) {
      console.error('Feedback test cleanup failed:', cleanupError);
      process.exitCode = 1;
    }
  }
})();
