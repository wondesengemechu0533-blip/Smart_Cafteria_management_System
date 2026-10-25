const CHAPA_API_URL = 'https://api.chapa.co/v1';
const CHAPA_MODE = (process.env.CHAPA_MODE || (
  process.env.NODE_ENV === 'production' ? 'live' : 'test'
)).trim().toLowerCase();
// Bound the complete request, including reading Chapa's response body.
const CHAPA_TIMEOUT_MS = Number(process.env.CHAPA_TIMEOUT_MS) || 25000;

const chapaRequest = async (path, options = {}) => {
  const secretKey = (process.env.CHAPA_SECRET_KEY || '').trim();
  if (!secretKey) {
    const error = new Error('CHAPA_SECRET_KEY is not configured');
    error.statusCode = 500;
    throw error;
  }
  if (CHAPA_MODE !== 'test' && CHAPA_MODE !== 'live') {
    const error = new Error('CHAPA_MODE must be either "test" or "live"');
    error.statusCode = 500;
    throw error;
  }
  if (CHAPA_MODE === 'test' && !secretKey.startsWith('CHASECK_TEST-')) {
    const error = new Error('CHAPA_MODE=test requires a Chapa test secret key');
    error.statusCode = 500;
    throw error;
  }
  if (CHAPA_MODE === 'live' && secretKey.startsWith('CHASECK_TEST-')) {
    const error = new Error('CHAPA_MODE=live requires a Chapa live secret key');
    error.statusCode = 500;
    throw error;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CHAPA_TIMEOUT_MS);
  let data;
  let status;
  let ok;
  try {
    const response = await fetch(`${CHAPA_API_URL}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    status = response.status;
    ok = response.ok;
    data = await response.json();
  } catch (error) {
    if (error && error.name === 'AbortError') {
      const timeoutError = new Error('Chapa request timed out');
      timeoutError.statusCode = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }

  if (!ok || data?.status !== 'success') {
    const error = new Error(data?.message || 'Chapa request failed');
    error.statusCode = status || 502;
    throw error;
  }

  return data;
};

exports.initialize = (payload) =>
  chapaRequest('/transaction/initialize', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

exports.verify = (txRef) => chapaRequest(`/transaction/verify/${encodeURIComponent(txRef)}`);

exports.initializeTelebirr = (payload) =>
  chapaRequest('/transaction/initialize', {
    method: 'POST',
    body: JSON.stringify({ ...payload, payment_method: 'telebirr' }),
  });
