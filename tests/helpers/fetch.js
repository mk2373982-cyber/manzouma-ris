// Browser-like authenticated test requests: obtain the synchronizer token from
// the real session endpoint, then send it with the actual Origin on mutations.
const nativeFetch = globalThis.fetch;
const tokens = new Map();
module.exports = async function testFetch(input, options = {}) {
  const url = new URL(input);
  const method = (options.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return nativeFetch(input, options);
  const headers = new Headers(options.headers || {});
  if (!headers.has('origin')) headers.set('origin', url.origin);
  if (!headers.has('x-requested-with')) headers.set('x-requested-with', 'XMLHttpRequest');
  const cookie = headers.get('cookie');
  if (cookie && !headers.has('x-csrf-token')) {
    const key = `${url.origin}|${cookie}`;
    let token = tokens.get(key);
    if (!token) {
      const response = await nativeFetch(new URL('/api/me', url), { headers: { cookie } });
      if (response.ok) {
        token = (await response.json()).csrf_token;
        if (token) tokens.set(key, token);
      } else await response.body?.cancel();
    }
    if (token) headers.set('x-csrf-token', token);
  }
  return nativeFetch(input, { ...options, headers });
};
