const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FEEDBACK_JS = path.join(__dirname, '..', '..', 'Frontend', 'src', 'js', 'feedback.js');

function element(id) {
  return {
    id,
    style: {},
    innerHTML: '',
    textContent: '',
    className: '',
    listeners: {},
    addEventListener(type, callback) {
      this.listeners[type] = callback;
    },
    querySelector(selector) {
      return selector === '#retry-feedback-load' ? { addEventListener() {} } : null;
    },
  };
}

async function renderFeedback(apiResult) {
  let currentApiResult = apiResult;
  const nodes = {
    'feedback-form': element('feedback-form'),
    'past-feedback-list': element('past-feedback-list'),
    'feedback-alert': element('feedback-alert'),
    'rating-text': element('rating-text'),
  };
  const domListeners = {};
  const windowListeners = {};
  const socketListeners = {};
  let socketConnectToken = null;
  const connectedListeners = [];
  let apiGetCount = 0;
  const sandbox = {
    console,
    document: {
      getElementById: (id) => nodes[id] || null,
      querySelectorAll: () => [],
      addEventListener(type, callback) {
        domListeners[type] = callback;
      },
    },
    localStorage: { getItem: (key) => key === 'auth_token' ? 'customer-token' : null },
    location: { search: '' },
    api: {
      get: async () => {
        apiGetCount += 1;
        if (currentApiResult instanceof Error) throw currentApiResult;
        return currentApiResult;
      },
    },
    getCurrentUser: () => ({ id: 'customer-1' }),
    socketClient: {
      on(eventName, callback) {
        if (eventName === 'connect') connectedListeners.push(callback);
        else socketListeners[eventName] = callback;
      },
      connect(token) {
        socketConnectToken = token;
      },
    },
    addEventListener(type, callback) {
      windowListeners[type] = callback;
    },
    getCurrentLanguage: () => 'en',
    alert() {},
    URLSearchParams,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const source = fs.readFileSync(FEEDBACK_JS, 'utf8')
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];\s*$/gm, '')
    .replace(/^export\s+(?=(?:async\s+)?function)/gm, '')
    .replace(/export default \{[\s\S]*?\};/, '');

  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: FEEDBACK_JS });
  domListeners.DOMContentLoaded();
  await new Promise((resolve) => setTimeout(resolve, 20));
  return {
    html: nodes['past-feedback-list'].innerHTML,
    socketListeners,
    windowListeners,
    nodes,
    getApiGetCount() {
      return apiGetCount;
    },
    getSocketConnectToken() {
      return socketConnectToken;
    },
    connectListeners: connectedListeners,
    setApiResult(value) {
      currentApiResult = value;
    },
  };
}

function verifyFeedbackSocketBridge() {
  const socketSourcePath = path.join(__dirname, '..', '..', 'Frontend', 'src', 'js', 'socket.js');
  const source = fs.readFileSync(socketSourcePath, 'utf8')
    .replace('export const socketClient =', 'const socketClient =')
    .replace('export default socketClient;', '')
    + '\nglobalThis.__socketClient = socketClient;';
  const rawListeners = {};
  let ioCreateCount = 0;
  const socket = {
    connected: false,
    auth: {},
    io: { on() {} },
    on(eventName, callback) {
      rawListeners[eventName] = callback;
    },
    emit() {},
    disconnect() {},
  };
  const sandbox = {
    console,
    window: {
      SOCKET_URL: '',
      __API_BASE: '',
      dispatchEvent() {},
    },
    localStorage: { getItem: () => null },
    document: { dispatchEvent() {} },
    CustomEvent: function CustomEvent() {},
    io: () => {
      ioCreateCount += 1;
      return socket;
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: socketSourcePath });
  sandbox.__socketClient.connect('customer-token');
  sandbox.__socketClient.connect('customer-token');
  assert.strictEqual(ioCreateCount, 1, 'shared Socket.IO client created duplicate connections');

  let receivedReply = null;
  sandbox.__socketClient.on('feedback:reply', (payload) => {
    receivedReply = payload;
  });
  rawListeners['feedback:reply']({ reply: 'Thanks for sharing.' });
  assert.strictEqual(receivedReply && receivedReply.reply, 'Thanks for sharing.', 'raw feedback reply was not bridged to the customer page');
}

(async () => {
  const response = {
    success: true,
    feedback: [{
      id: 'feedback-1',
      rating: 5,
      comment: 'Great service',
      reply: '',
      repliedAt: '2026-10-23T12:00:00.000Z',
      createdAt: '2026-10-22T12:00:00.000Z',
    }],
  };
  const page = await renderFeedback(response);
  assert.strictEqual(page.getSocketConnectToken(), 'customer-token', 'feedback page did not initialize the shared Socket.IO connection');
  assert.ok(!page.html.includes('Reply from our team'), 'unreplied feedback unexpectedly showed a reply');

  const listRequestsBeforeReply = page.getApiGetCount();
  page.socketListeners['feedback:reply']({
    id: 'feedback-1',
    reply: 'Thank you for your feedback.',
    repliedAt: '2026-10-23T12:00:00.000Z',
    status: 'RESOLVED',
  });
  assert.strictEqual(page.getApiGetCount(), listRequestsBeforeReply, 'reply event triggered an unnecessary list fetch');
  assert.ok(page.nodes['past-feedback-list'].innerHTML.includes('Reply from our team'), 'realtime feedback reply did not refresh the customer list');
  assert.ok(page.nodes['past-feedback-list'].innerHTML.includes('Thank you for your feedback.'), 'saved reply was not rendered');
  assert.ok(page.nodes['past-feedback-list'].innerHTML.includes('Resolved'), 'realtime reply status was not applied');
  page.connectListeners[0]();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(page.getApiGetCount() > listRequestsBeforeReply, 'reconnect did not reconcile feedback missed while offline');
  verifyFeedbackSocketBridge();

  const errorPage = await renderFeedback(new Error('API unavailable'));
  assert.ok(errorPage.html.includes('API unavailable'), 'API error was not shown');
  assert.ok(!errorPage.html.includes('No reviews yet'), 'API failure was presented as an empty history');

  console.log('PASS customer feedback displays saved replies and reports load failures accurately');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
