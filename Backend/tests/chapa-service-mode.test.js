const assert = require('assert');

const originalFetch = global.fetch;
const originalEnv = {
  CHAPA_MODE: process.env.CHAPA_MODE,
  CHAPA_SECRET_KEY: process.env.CHAPA_SECRET_KEY,
  CHAPA_TIMEOUT_MS: process.env.CHAPA_TIMEOUT_MS,
  NODE_ENV: process.env.NODE_ENV,
};

const loadChapaService = () => {
  const servicePath = require.resolve('../src/services/chapa.service');
  delete require.cache[servicePath];
  return require(servicePath);
};

(async () => {
  let request;
  global.fetch = async (url, options) => {
    request = { url, options };
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', data: { checkout_url: 'https://checkout.test' } }),
    };
  };

  try {
    process.env.NODE_ENV = 'development';
    delete process.env.CHAPA_MODE;
    process.env.CHAPA_SECRET_KEY = 'CHASECK_TEST-unit-test-secret';

    let chapa = loadChapaService();
    const initialized = await chapa.initialize({ amount: '25', currency: 'ETB' });
    assert.strictEqual(initialized.data.checkout_url, 'https://checkout.test');
    assert.strictEqual(request.url, 'https://api.chapa.co/v1/transaction/initialize');
    assert.strictEqual(request.options.headers.Authorization, 'Bearer CHASECK_TEST-unit-test-secret');

    process.env.CHAPA_MODE = 'test';
    process.env.CHAPA_SECRET_KEY = 'CHASECK-unit-test-secret';
    await assert.rejects(
      chapa.initialize({ amount: '25', currency: 'ETB' }),
      /CHAPA_MODE=test requires a Chapa test secret key/
    );

    process.env.CHAPA_MODE = 'live';
    process.env.CHAPA_SECRET_KEY = 'CHASECK-unit-test-secret';
    chapa = loadChapaService();
    await chapa.initialize({ amount: '25', currency: 'ETB' });
    assert.strictEqual(request.options.headers.Authorization, 'Bearer CHASECK-unit-test-secret');

    process.env.CHAPA_SECRET_KEY = 'CHASECK_TEST-unit-test-secret';
    await assert.rejects(
      chapa.initialize({ amount: '25', currency: 'ETB' }),
      /CHAPA_MODE=live requires a Chapa live secret key/
    );

    process.env.CHAPA_MODE = 'test';
    process.env.CHAPA_SECRET_KEY = 'CHASECK_TEST-unit-test-secret';
    process.env.CHAPA_TIMEOUT_MS = '10';
    global.fetch = async (url, options) => ({
      ok: true,
      status: 200,
      json: () => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted while reading response');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      }),
    });
    chapa = loadChapaService();
    await assert.rejects(
      chapa.initialize({ amount: '25', currency: 'ETB' }),
      /Chapa request timed out/
    );

    console.log('Chapa mode tests passed.');
  } finally {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    delete require.cache[require.resolve('../src/services/chapa.service')];
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
