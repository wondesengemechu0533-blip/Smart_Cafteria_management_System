const assert = require('assert');
const MenuItem = require('../src/models/MenuItem');
const Category = require('../src/models/Category');
const menuController = require('../src/controllers/menu.controller');
const categoryController = require('../src/controllers/category.controller');
const adminMenuController = require('../src/controllers/admin.menu.controller');
const adminCategoryController = require('../src/controllers/admin.category.controller');

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function assertRetryableDatabaseError(handler, model, method) {
  const original = model[method];
  const error = new Error('Server selection timed out after 5000 ms');
  error.name = 'MongoServerSelectionError';
  model[method] = () => {
    throw error;
  };

  const response = createResponse();
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    await handler({ query: {} }, response);
  } finally {
    console.error = originalConsoleError;
    model[method] = original;
  }

  assert.strictEqual(response.statusCode, 503);
  assert.strictEqual(response.body.success, false);
  assert.strictEqual(response.body.retryable, true);
  assert.strictEqual(response.body.error, 'Database temporarily unavailable, please retry');
}

(async () => {
  await assertRetryableDatabaseError(menuController.getAllMenuItems, MenuItem, 'find');
  await assertRetryableDatabaseError(categoryController.getAllCategories, Category, 'find');
  await assertRetryableDatabaseError(adminMenuController.getAllMenuItems, MenuItem, 'find');
  await assertRetryableDatabaseError(adminCategoryController.getAllCategories, Category, 'find');
  console.log('Menu and category database errors are returned as retryable 503 responses.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
