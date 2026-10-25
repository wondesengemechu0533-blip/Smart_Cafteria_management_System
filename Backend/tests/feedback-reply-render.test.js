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
  const nodes = {
    'feedback-form': element('feedback-form'),
    'past-feedback-list': element('past-feedback-list'),
    'feedback-alert': element('feedback-alert'),
    'rating-text': element('rating-text'),
  };
  const domListeners = {};
  const windowListeners = {};
  const sandbox = {
    console,
    document: {
      getElementById: (id) => nodes[id] || null,
      querySelectorAll: () => [],
      addEventListener(type, callback) {
        domListeners[type] = callback;
      },
    },
    localStorage: { getItem: () => null },
    location: { search: '' },
    api: {
      get: async () => {
        if (apiResult instanceof Error) throw apiResult;
        return apiResult;
      },
    },
    getCurrentUser: () => ({ id: 'customer-1' }),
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
  return nodes['past-feedback-list'].innerHTML;
}

(async () => {
  const html = await renderFeedback({
    success: true,
    feedback: [{
      rating: 5,
      comment: 'Great service',
      reply: 'Thank you for your feedback.',
      repliedAt: '2026-10-23T12:00:00.000Z',
      createdAt: '2026-10-22T12:00:00.000Z',
    }],
  });
  assert.ok(html.includes('Reply from our team'), 'reply label was not rendered');
  assert.ok(html.includes('Thank you for your feedback.'), 'saved reply was not rendered');

  const errorHtml = await renderFeedback(new Error('API unavailable'));
  assert.ok(errorHtml.includes('API unavailable'), 'API error was not shown');
  assert.ok(!errorHtml.includes('No reviews yet'), 'API failure was presented as an empty history');

  console.log('PASS customer feedback displays saved replies and reports load failures accurately');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
