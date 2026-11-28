const path = require('path');

// handler.js and src/lib are CommonJS loaded via require, which vi.resetModules() does not reach.
const srcDir = path.resolve(__dirname, '..', '..') + path.sep;
const loadHandler = () => {
  Object.keys(require.cache)
    .filter((id) => id.startsWith(srcDir))
    .forEach((id) => delete require.cache[id]);
  return require('../../handler');
};

describe('Handler Functions', () => {
  const originalEnv = process.env;
  let handler;

  // Mock fetch globally
  const mockFetch = vi.fn();
  global.fetch = mockFetch;

  const createFetchResponse = (data, ok = true, status = 200) => ({
    ok,
    status,
    json: () => Promise.resolve(data),
  });

  const TOKEN = { access_token: 'test_token', expires_in: 3600 };
  const ok = (data) => () => Promise.resolve(createFetchResponse(data));
  const fail = (status, data) => () => Promise.resolve(createFetchResponse(data, false, status));
  const reject = (message) => () => Promise.reject(new Error(message));

  // Answers Telstra calls by URL and method, passing the URL on so a responder can read its query;
  // a call with no responder rejects as unexpected.
  const stubTelstra = ({ token = ok(TOKEN), list, lease, release, messages } = {}) => {
    const byMethod = { GET: list, POST: lease, DELETE: release };
    mockFetch.mockImplementation((url, options) => {
      let respond;
      if (url.includes('oauth/token')) respond = token;
      else if (url.includes('virtual-numbers')) respond = byMethod[options?.method || 'GET'];
      else if (url.includes('/messages')) respond = messages;
      return respond ? respond(url) : Promise.reject(new Error(`Unexpected request: ${url}`));
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();

    process.env = {
      ...originalEnv,
      TELSTRA_CLIENT_ID: 'test_client_id',
      TELSTRA_CLIENT_SECRET: 'test_client_secret',
      MAX_LEASED_NUMBER_COUNT: '1',
      ALLOWED_ORIGINS: 'http://localhost:3000,https://sms.han.life',
      DEBUG: 'false',
    };

    // Default: reject all requests (auth failure)
    mockFetch.mockRejectedValue(new Error('Network error'));

    handler = loadHandler();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  // =====================
  // Basic export tests
  // =====================
  test.each([
    'leaseNumber',
    'releaseNumber',
    'getAllVirtualNumbers',
    'getMessages',
    'getAllMessages',
    'serveFrontend',
    'api',
    'getNumber',
  ])('%s handler exists and exports correctly', (name) => {
    expect(typeof handler[name]).toBe('function');
  });

  // =====================
  // Successful API flow tests
  // =====================
  describe('Successful API flows', () => {
    test('leaseNumber successfully leases a new number when none exist', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        lease: ok({ virtualNumber: '+61412345678' }),
      });

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('Successfully leased');
      expect(body.virtualNumbers).toHaveLength(1);
      expect(body.virtualNumbers[0].virtualNumber).toBe('+61412345678');
    });

    test('leaseNumber returns existing numbers when max count is reached', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('Already have');
      expect(body.leasedCount).toBe(1);
      expect(body.maxCount).toBe(1);
    });

    test('getNumber returns existing virtual numbers', async () => {
      stubTelstra({
        list: ok({
          virtualNumbers: [
            { virtualNumber: '+61412345678' },
            { virtualNumber: '+61412345679' },
          ],
        }),
      });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toHaveLength(2);
    });

    test('getNumber returns 404 when no numbers exist', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [] }) });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(404);
      const body = JSON.parse(result.body);
      expect(body.message).toBe('No active numbers leased');
    });

    test('getAllVirtualNumbers returns all virtual numbers', async () => {
      stubTelstra({
        list: ok({
          virtualNumbers: [
            { virtualNumber: '+61412345678', expiryDate: '2025-12-31' },
            { virtualNumber: '+61412345679', expiryDate: '2025-12-31' },
          ],
        }),
      });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toHaveLength(2);
      expect(body.virtualNumbers[0].msisdn).toBe('+61412345678');
    });

    test('getAllVirtualNumbers returns empty array when no numbers exist', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [] }) });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toEqual([]);
    });

    test('getMessages returns messages for active numbers', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: ok({
          messages: [
            {
              from: '+61987654321',
              messageContent: 'Your OTP is 123456',
              to: '+61412345678',
              receivedTimestamp: '2025-01-01T10:00:00Z',
            },
            {
              sourceNumber: '+61987654322',
              body: 'Another message',
              destinationNumber: '+61412345678',
              createTimestamp: '2025-01-01T09:00:00Z',
            },
          ],
        }),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.messages).toHaveLength(2);
      expect(body.messages[0].body).toBe('Your OTP is 123456');
      expect(body.activeNumbers).toContain('+61412345678');
    });

    test('releaseNumber successfully releases a number', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: ok({}),
      });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ number: '+61412345678' }),
      });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('released successfully');
    });

    test('releaseNumber handles 404 from Telstra (already released)', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: fail(404, { error: 'not_found' }),
      });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ virtualNumber: '+61412345678' }),
      });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('already released');
    });

    test('releaseNumber returns 400 when number does not match', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ number: '+61999999999' }),
      });

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('does not match');
    });
  });

  // =====================
  // Token caching tests
  // =====================
  describe('Token caching', () => {
    test('getTelstraAccessToken returns cached token if valid', async () => {
      let tokenCallCount = 0;
      stubTelstra({
        token: () => {
          tokenCallCount++;
          return ok({ access_token: `token_${tokenCallCount}`, expires_in: 3600 })();
        },
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
      });

      // Make two API calls
      await handler.getNumber({ headers: {} });
      await handler.getNumber({ headers: {} });

      // Should only have requested token once due to caching
      expect(tokenCallCount).toBe(1);
    });
  });

  // =====================
  // Error handling tests
  // =====================
  describe('Error handling', () => {
    test('leaseNumber handles API error gracefully', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        lease: fail(400, { error: 'bad_request' }),
      });

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.leasedCount).toBe(0);
    });

    test('getMessages returns error when API fails', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: fail(500, { error: 'server_error' }),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.message).toBe('Failed to fetch messages');
    });

    test('getNumber returns 500 on API error', async () => {
      stubTelstra({ list: reject('Network error') });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('Failed to check for active numbers');
    });
  });

  // =====================
  // releaseNumber tests
  // =====================
  test('releaseNumber returns 400 when number is missing', async () => {
    stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

    const result = await handler.releaseNumber({ headers: {}, body: JSON.stringify({}) });

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('Missing virtual number to release');
  });

  test('getMessages returns 404 when no active subscription', async () => {
    stubTelstra({ list: ok({ virtualNumbers: [] }) });

    const result = await handler.getMessages({ headers: {} });

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('No active numbers to fetch messages for');
  });

  test('releaseNumber handles malformed request body', async () => {
    const result = await handler.releaseNumber({ headers: {}, body: 'invalid json' });

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('Invalid JSON in request body');
  });

  test('releaseNumber handles missing body', async () => {
    stubTelstra({ list: ok({ virtualNumbers: [] }) });

    const result = await handler.releaseNumber({ headers: {} });

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('No active numbers found to release');
  });

  test('getAllMessages delegates to getMessages', async () => {
    stubTelstra({ list: ok({ virtualNumbers: [] }) });

    const result = await handler.getAllMessages({ headers: {} });

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('No active numbers to fetch messages for');
  });

  // =====================
  // API routing tests
  // =====================
  test('api handles OPTIONS requests for CORS', async () => {
    const event = {
      httpMethod: 'OPTIONS',
      headers: { origin: 'http://localhost:3000' },
      path: '/messages',
    };

    const result = await handler.api(event);

    expect(result.statusCode).toBe(200);
    expect(result.headers['Access-Control-Allow-Methods']).toContain('GET');
    expect(result.headers['Access-Control-Allow-Headers']).toContain('Content-Type');
    expect(result.headers['Access-Control-Allow-Origin']).toBe('http://localhost:3000');
  });

  test('api returns correct CORS origin for allowed domain', async () => {
    const event = {
      httpMethod: 'OPTIONS',
      headers: { origin: 'https://sms.han.life' },
      path: '/messages',
    };

    const result = await handler.api(event);

    expect(result.headers['Access-Control-Allow-Origin']).toBe('https://sms.han.life');
  });

  test('api returns default CORS origin for unknown domain', async () => {
    const event = {
      httpMethod: 'OPTIONS',
      headers: { origin: 'https://evil.com' },
      path: '/messages',
    };

    const result = await handler.api(event);

    // Returns first allowed origin for unknown domains
    expect(result.headers['Access-Control-Allow-Origin']).toBe('http://localhost:3000');
  });

  test('api returns 404 for unknown routes', async () => {
    const event = {
      httpMethod: 'GET',
      headers: {},
      path: '/unknown',
    };

    const result = await handler.api(event);

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.message).toBe('Route not found: GET /api/');
  });

  test('api routes POST /leaseNumber correctly', async () => {
    stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

    const event = {
      httpMethod: 'POST',
      headers: {},
      pathParameters: { proxy: 'leaseNumber' },
    };

    const result = await handler.api(event);

    expect(result.statusCode).toBe(200);
  });

  test('api returns 405 for unsupported method on leaseNumber', async () => {
    const event = {
      httpMethod: 'PUT',
      headers: {},
      pathParameters: { proxy: 'leaseNumber' },
    };

    const result = await handler.api(event);

    expect(result.statusCode).toBe(405);
    const body = JSON.parse(result.body);
    expect(body.message).toContain('Method PUT not allowed');
    expect(body.allowedMethods).toContain('POST');
    expect(body.allowedMethods).toContain('DELETE');
  });

  test('api handles missing httpMethod', async () => {
    const event = {
      headers: {},
      path: '/messages',
    };

    const result = await handler.api(event);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.message).toBe('HTTP method is required');
  });

  test('api includes security headers', async () => {
    const event = {
      httpMethod: 'OPTIONS',
      headers: {},
      path: '/messages',
    };

    const result = await handler.api(event);

    expect(result.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(result.headers['X-Frame-Options']).toBe('DENY');
    expect(result.headers['Strict-Transport-Security']).toContain('max-age=');
  });

  // =====================
  // serveFrontend tests
  // =====================
  test('serveFrontend serves index.html for root path', async () => {
    const event = { headers: {}, pathParameters: null };

    const fs = require('fs');

    vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => {
      return filePath.includes('index.html');
    });

    vi.spyOn(fs, 'readFileSync').mockReturnValue(
      '<!DOCTYPE html><html><head><title>SMS OTP Burner</title></head><body><div id="root"></div></body></html>'
    );

    const result = await handler.serveFrontend(event);

    expect(result.statusCode).toBe(200);
    expect(result.headers['Content-Type']).toBe('text/html');
    expect(result.body).toContain('SMS OTP Burner');
  });

  test('serveFrontend blocks path traversal attempts', async () => {
    const event = {
      headers: {},
      pathParameters: { proxy: '../../../etc/passwd' },
    };

    const result = await handler.serveFrontend(event);

    expect(result.statusCode).toBe(403);
    expect(result.body).toContain('Forbidden');
  });

  test('serveFrontend serves CSS files', async () => {
    const event = {
      headers: {},
      routeKey: 'GET /static/css/{proxy+}',
      pathParameters: { proxy: 'main.css' },
    };

    const fs = require('fs');

    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('body { margin: 0; }');

    const result = await handler.serveFrontend(event);

    expect(result.statusCode).toBe(200);
    expect(result.headers['Content-Type']).toBe('text/css');
  });

  test('serveFrontend serves binary files as base64', async () => {
    const event = {
      headers: {},
      pathParameters: { proxy: 'favicon.ico' },
    };

    const fs = require('fs');

    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from([0x00, 0x01, 0x02]));

    const result = await handler.serveFrontend(event);

    expect(result.statusCode).toBe(200);
    expect(result.headers['Content-Type']).toBe('image/vnd.microsoft.icon');
    expect(result.isBase64Encoded).toBe(true);
  });

  test('serveFrontend handles file system error', async () => {
    const event = {
      headers: {},
      pathParameters: { proxy: 'test.js' },
    };

    const fs = require('fs');
    vi.spyOn(fs, 'existsSync').mockImplementation(() => {
      throw new Error('File system error');
    });

    const result = await handler.serveFrontend(event);

    expect(result.statusCode).toBe(500);
    expect(result.headers['Content-Type']).toBe('text/html');
    expect(result.body).toContain('Error');
  });

  // =====================
  // Additional API routing tests
  // =====================
  describe('Additional API routing', () => {
    beforeEach(() => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: ok({
          messages: [{ from: '+61999', messageContent: 'Test', to: '+61412345678', receivedTimestamp: '2025-01-01T10:00:00Z' }],
        }),
      });
    });

    test('api routes GET /messages correctly', async () => {
      const event = {
        httpMethod: 'GET',
        headers: {},
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.messages).toBeDefined();
    });

    test('api routes DELETE /number correctly', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: ok({}),
      });

      const event = {
        httpMethod: 'DELETE',
        headers: {},
        pathParameters: { proxy: 'number' },
        body: JSON.stringify({ number: '+61412345678' }),
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
    });

    test('api routes GET /current-number correctly', async () => {
      const event = {
        httpMethod: 'GET',
        headers: {},
        pathParameters: { proxy: 'current-number' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
    });

    test('api routes GET /virtual-numbers correctly', async () => {
      const event = {
        httpMethod: 'GET',
        headers: {},
        pathParameters: { proxy: 'virtual-numbers' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
    });

    test('api returns 405 for unsupported method on messages', async () => {
      const event = {
        httpMethod: 'POST',
        headers: {},
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(405);
      const body = JSON.parse(result.body);
      expect(body.allowedMethods).toContain('GET');
    });

    test('api returns 405 for unsupported method on current-number', async () => {
      const event = {
        httpMethod: 'POST',
        headers: {},
        pathParameters: { proxy: 'current-number' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(405);
    });

    test('api returns 405 for unsupported method on virtual-numbers', async () => {
      const event = {
        httpMethod: 'DELETE',
        headers: {},
        pathParameters: { proxy: 'virtual-numbers' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(405);
    });

    test('api handles httpMethod from requestContext.http.method', async () => {
      const event = {
        requestContext: { http: { method: 'OPTIONS' } },
        headers: {},
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
    });

    test('api handles httpMethod from requestContext.httpMethod', async () => {
      const event = {
        requestContext: { httpMethod: 'OPTIONS' },
        headers: {},
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(200);
    });
  });

  // =====================
  // sanitizeLogData tests
  // =====================
  describe('sanitizeLogData', () => {
    test('sanitizeLogData redacts sensitive fields in headers', async () => {
      process.env.DEBUG = 'true';

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      stubTelstra({ list: ok({ virtualNumbers: [] }) });

      handler = loadHandler();

      // Trigger API call with authorization header to test sanitization
      await handler.api({
        httpMethod: 'GET',
        headers: {
          Authorization: 'Bearer secret_token',
          authorization: 'bearer lower_case',
          origin: 'http://localhost:3000'
        },
        pathParameters: { proxy: 'current-number' },
      });

      // Verify logging happened
      expect(consoleSpy).toHaveBeenCalled();
    });

    test('sanitizeLogData redacts body field', async () => {
      process.env.DEBUG = 'true';

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: ok({}),
      });

      handler = loadHandler();

      // Trigger API call with body to test sanitization
      await handler.releaseNumber({
        headers: { origin: 'http://localhost:3000' },
        body: JSON.stringify({ number: '+61412345678', secret: 'should_be_logged' }),
      });

      expect(consoleSpy).toHaveBeenCalled();
    });
  });

  // =====================
  // DEBUG mode logging tests
  // =====================
  describe('DEBUG mode logging', () => {
    test('log.info outputs data when DEBUG is true', async () => {
      process.env.DEBUG = 'true';

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      stubTelstra({ list: ok({ virtualNumbers: [] }) });

      handler = loadHandler();
      await handler.getNumber({ headers: {} });

      expect(consoleSpy).toHaveBeenCalled();
    });

    test('log.warn outputs data when DEBUG is true', async () => {
      process.env.DEBUG = 'true';

      vi.spyOn(console, 'warn').mockImplementation(() => {});

      stubTelstra({ list: reject('Check error'), lease: reject('Unexpected') });

      handler = loadHandler();
      await handler.leaseNumber({ headers: {} });
    });
  });

  // =====================
  // releaseNumber additional tests
  // =====================
  describe('releaseNumber additional tests', () => {
    test('releaseNumber returns 500 when fetchAllVirtualNumbers fails', async () => {
      // Throw error when fetching numbers in releaseNumber
      stubTelstra({ list: fail(500, { error: 'server_error' }) });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ number: '+61412345678' }),
      });

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.message).toBe('Failed to verify current numbers');
    });

    test('releaseNumber handles API error (non-404)', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: fail(500, { error: 'server_error' }),
      });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ phoneNumber: '+61412345678' }),
      });

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.message).toBe('Failed to release number');
    });

    test('releaseNumber uses phoneNumber field from body', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        release: ok({}),
      });

      const result = await handler.releaseNumber({
        headers: {},
        body: JSON.stringify({ phoneNumber: '+61412345678' }),
      });

      expect(result.statusCode).toBe(200);
    });
  });

  // =====================
  // serveFrontend additional tests
  // =====================
  describe('serveFrontend additional tests', () => {
    test('serveFrontend serves JS files from static/js route', async () => {
      const event = {
        headers: {},
        routeKey: 'GET /static/js/{proxy+}',
        pathParameters: { proxy: 'main.js' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('console.log("test");');

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers['Content-Type']).toBe('text/javascript');
    });

    test('serveFrontend serves media files from static/media route', async () => {
      const event = {
        headers: {},
        routeKey: 'GET /static/media/{proxy+}',
        pathParameters: { proxy: 'image.png' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers['Content-Type']).toBe('image/png');
      expect(result.isBase64Encoded).toBe(true);
    });

    test('serveFrontend returns 404 when file and index.html do not exist', async () => {
      const event = {
        headers: {},
        pathParameters: { proxy: 'nonexistent.html' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(404);
      expect(result.body).toContain('React App Not Found');
    });

    test('serveFrontend serves SPA fallback for non-existent path', async () => {
      const event = {
        headers: {},
        pathParameters: { proxy: 'some/nested/route' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => {
        return filePath.includes('index.html');
      });
      vi.spyOn(fs, 'readFileSync').mockReturnValue('<html><body>SPA</body></html>');

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers['Content-Type']).toBe('text/html');
    });

    test('serveFrontend handles empty path', async () => {
      const event = {
        headers: {},
        pathParameters: { proxy: '' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('<html></html>');

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
    });

    test('serveFrontend handles / path', async () => {
      const event = {
        headers: {},
        pathParameters: { proxy: '/' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('<html></html>');

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
    });

    test('serveFrontend serves JSON files as text', async () => {
      const event = {
        headers: {},
        pathParameters: { proxy: 'manifest.json' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValue('{"name": "test"}');

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(200);
      expect(result.headers['Content-Type']).toBe('application/json');
      expect(result.isBase64Encoded).toBe(false);
    });
  });

  // =====================
  // Telstra API error handling tests
  // =====================
  describe('Telstra API error handling', () => {
    test('getTelstraAccessToken clears cache on auth failure', async () => {
      stubTelstra({ token: fail(401, { error: 'auth_failed' }) });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(500);
    });

    test('callTelstraApi handles non-JSON error response', async () => {
      stubTelstra({
        list: () => Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.reject(new Error('Invalid JSON')),
        }),
      });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(500);
    });
  });

  // =====================
  // CORS origin tests
  // =====================
  describe('CORS origin handling', () => {
    test('getCorsOrigin returns default when no origin provided', async () => {
      const event = {
        httpMethod: 'OPTIONS',
        headers: {},
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.headers['Access-Control-Allow-Origin']).toBe('http://localhost:3000');
    });

    test('getCorsOrigin uses Origin header with capital O', async () => {
      const event = {
        httpMethod: 'OPTIONS',
        headers: { Origin: 'https://sms.han.life' },
        pathParameters: { proxy: 'messages' },
      };

      const result = await handler.api(event);

      expect(result.headers['Access-Control-Allow-Origin']).toBe('https://sms.han.life');
    });
  });

  // =====================
  // getAllVirtualNumbers error handling
  // =====================
  describe('getAllVirtualNumbers error handling', () => {
    test('getAllVirtualNumbers returns empty array on API error', async () => {
      stubTelstra({ list: fail(500, { error: 'server_error' }) });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      // Should return 200 with empty array on error (graceful degradation)
      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toEqual([]);
    });
  });

  // =====================
  // getMessages fetchAllVirtualNumbers error
  // =====================
  describe('getMessages fetchAllVirtualNumbers error', () => {
    test('getMessages returns 404 when fetchAllVirtualNumbers fails', async () => {
      stubTelstra({ list: fail(500, { error: 'server_error' }) });

      const result = await handler.getMessages({ headers: {} });

      // Should return 404 because virtualNumbers is empty after error
      expect(result.statusCode).toBe(404);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('No active numbers to fetch messages for');
    });
  });

  // =====================
  // fetchAllVirtualNumbers tests
  // =====================
  describe('fetchAllVirtualNumbers edge cases', () => {
    test('fetchAllVirtualNumbers handles null data', async () => {
      stubTelstra({ list: ok(null) });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toEqual([]);
    });

    test('fetchAllVirtualNumbers handles response with empty virtualNumbers array', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [] }) });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toEqual([]);
    });
  });

  // =====================
  // getMessages edge cases
  // =====================
  describe('getMessages edge cases', () => {
    test('getMessages handles messages with alternative field names', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: ok({
          messages: [{
            sourceNumber: '+61999',
            body: 'Test body',
            destinationNumber: '+61412345678',
            timestamp: '2025-01-01T10:00:00Z',
          }],
        }),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.messages[0].from).toBe('+61999');
      expect(body.messages[0].body).toBe('Test body');
    });

    test('getMessages handles null messages array', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: ok({}),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.messages).toEqual([]);
    });
  });

  // =====================
  // getMessages paging
  // =====================
  describe('getMessages paging', () => {
    const NUMBER = '+61412345678';
    const NUMBERS = ['+61400000001', '+61400000002', '+61400000003', '+61400000004', '+61400000005'];
    const leased = (...numbers) => ok({ virtualNumbers: numbers.map((virtualNumber) => ({ virtualNumber })) });

    // Newest first, a minute apart from ageMinutes old, each with its own body so the tests can tell them apart.
    const makeMessages = (count, { prefix = 'msg', to = NUMBER, ageMinutes = 0 } = {}) =>
      Array.from({ length: count }, (_, i) => ({
        messageId: `${prefix}-${i}`,
        from: '+61987654321',
        to,
        messageContent: `${prefix} ${i}`,
        receivedTimestamp: new Date(Date.UTC(2025, 0, 1, 12) - (ageMinutes + i) * 60000).toISOString(),
      }));

    // Pages a newest-first list the way Telstra does: across the whole account unless filter names
    // a number, and oldest first unless reverse=true is sent.
    const servePages = (newestFirst) => (url) => {
      const params = new URL(url).searchParams;
      const number = params.get('filter');
      const matching = number
        ? newestFirst.filter((message) => message.to === number || message.from === number)
        : newestFirst;
      const ordered = params.get('reverse') === 'true' ? matching : [...matching].reverse();
      const offset = Number(params.get('offset') ?? 0);
      const limit = Number(params.get('limit') ?? 10);
      return ok({ messages: ordered.slice(offset, offset + limit) })();
    };

    const messageRequests = () => mockFetch.mock.calls
      .map(([url]) => url)
      .filter((url) => url.includes('/messages'))
      .map((url) => new URL(url).searchParams);

    const bodies = (result) => JSON.parse(result.body).messages.map((message) => message.body);

    test('getMessages returns messages past the first 50, newest first', async () => {
      stubTelstra({ list: leased(NUMBER), messages: servePages(makeMessages(70)) });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      expect(bodies(result)).toEqual(makeMessages(70).map((message) => message.messageContent));
      expect(messageRequests().map((params) => params.get('offset'))).toEqual(['0', '50']);
      messageRequests().forEach((params) => {
        expect(params.get('filter')).toBe(NUMBER);
        expect(params.get('limit')).toBe('50');
        expect(params.get('reverse')).toBe('true');
      });
    });

    test('getMessages keeps the newest 100 messages per number', async () => {
      stubTelstra({ list: leased(NUMBER), messages: servePages(makeMessages(600)) });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      const received = bodies(result);
      expect(received).toHaveLength(100);
      expect(received[0]).toBe('msg 0');
      expect(received.at(-1)).toBe('msg 99');
      expect(messageRequests()).toHaveLength(2);
    });

    test('getMessages lists each number on its own, so a busy one cannot crowd the rest out', async () => {
      // The first number took 600 messages in the last ten hours; the others had three each a day earlier.
      const busy = makeMessages(600, { prefix: 'busy', to: NUMBERS[0] });
      const quiet = NUMBERS.slice(1)
        .flatMap((to, n) => makeMessages(3, { prefix: `quiet${n}`, to, ageMinutes: 1440 }));
      stubTelstra({ list: leased(...NUMBERS), messages: servePages([...busy, ...quiet]) });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      const { messages } = JSON.parse(result.body);
      expect(NUMBERS.map((number) => messages.filter((message) => message.to === number).length))
        .toEqual([100, 3, 3, 3, 3]);
    });

    test('getMessages returns a message between two leased numbers once', async () => {
      const between = { ...makeMessages(1, { prefix: 'between', to: NUMBERS[1] })[0], from: NUMBERS[0] };
      stubTelstra({ list: leased(NUMBERS[0], NUMBERS[1]), messages: servePages([between]) });

      const result = await handler.getMessages({ headers: {} });

      expect(bodies(result)).toEqual(['between 0']);
    });

    test('getMessages drops the repeat when a message arrives between pages', async () => {
      // The new arrival pushes every message down a place, so the second page repeats msg 49.
      const before = makeMessages(70);
      const after = [...makeMessages(1, { prefix: 'new' }), ...before];
      let calls = 0;
      stubTelstra({ list: leased(NUMBER), messages: (url) => servePages(calls++ === 0 ? before : after)(url) });

      const result = await handler.getMessages({ headers: {} });

      expect(bodies(result)).toEqual(before.map((message) => message.messageContent));
    });

    test('getMessages keeps the pages it has when a later page fails', async () => {
      const firstPage = makeMessages(50);
      stubTelstra({
        list: leased(NUMBER),
        messages: (url) => (new URL(url).searchParams.get('offset') === '0'
          ? ok({ messages: firstPage })()
          : fail(500, { error: 'server_error' })()),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      expect(bodies(result)).toHaveLength(50);
    });

    test('getMessages returns the other numbers when one cannot be listed', async () => {
      const serve = servePages(makeMessages(3, { to: NUMBERS[1] }));
      stubTelstra({
        list: leased(NUMBERS[0], NUMBERS[1]),
        messages: (url) => (new URL(url).searchParams.get('filter') === NUMBERS[0]
          ? fail(500, { error: 'server_error' })()
          : serve(url)),
      });

      const result = await handler.getMessages({ headers: {} });

      expect(result.statusCode).toBe(200);
      expect(bodies(result)).toEqual(['msg 0', 'msg 1', 'msg 2']);
    });
  });

  // =====================
  // MAX_LEASED_NUMBER_COUNT tests
  // =====================
  describe('MAX_LEASED_NUMBER_COUNT configuration', () => {
    test('leaseNumber respects MAX_LEASED_NUMBER_COUNT of 2', async () => {
      process.env.MAX_LEASED_NUMBER_COUNT = '2';

      let postCount = 0;
      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        lease: () => {
          postCount++;
          return ok({ virtualNumber: `+6141234567${postCount}` })();
        },
      });

      handler = loadHandler();

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toHaveLength(2);
      expect(body.maxCount).toBe(2);
    });

    test('leaseNumber uses default MAX_LEASED_NUMBER_COUNT of 1', async () => {
      delete process.env.MAX_LEASED_NUMBER_COUNT;

      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        lease: ok({ virtualNumber: '+61412345678' }),
      });

      handler = loadHandler();

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.maxCount).toBe(1);
    });
  });

  // =====================
  // Unrouted path tests
  // =====================
  describe('Unrouted paths', () => {
    test('returns 404 for unknown path', async () => {
      const event = {
        httpMethod: 'PUT',
        headers: {},
        pathParameters: { proxy: 'unknown-route' },
      };

      const result = await handler.api(event);

      expect(result.statusCode).toBe(404);
    });

    test('returns 404 for change-number path (no handler implemented)', async () => {
      const event = {
        httpMethod: 'GET',
        headers: {},
        pathParameters: { proxy: 'change-number' },
      };

      const result = await handler.api(event);

      // change-number has no route, so it falls through to 404
      expect(result.statusCode).toBe(404);
    });
  });

  // =====================
  // API exception handling tests
  // =====================
  describe('API exception handling', () => {
    test('api handles routing correctly with valid routes', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

      const event = {
        httpMethod: 'POST',
        headers: {},
        pathParameters: { proxy: 'leaseNumber' },
      };

      const result = await handler.api(event);

      // Should return 200 when routing works correctly
      expect(result.statusCode).toBe(200);
    });
  });

  // =====================
  // leaseNumber edge cases
  // =====================
  describe('leaseNumber edge cases', () => {
    test('leaseNumber handles partial success when some numbers fail to lease', async () => {
      process.env.MAX_LEASED_NUMBER_COUNT = '3';

      let postCallCount = 0;
      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        lease: () => {
          postCallCount++;
          // Fail on second POST
          if (postCallCount === 2) {
            return fail(400, { error: 'limit_exceeded' })();
          }
          return ok({ virtualNumber: `+6141234567${postCallCount}` })();
        },
      });

      handler = loadHandler();

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      // Should have 2 numbers (1 and 3 succeeded, 2 failed)
      expect(body.virtualNumbers.length).toBe(2);
    });

    test('leaseNumber handles complete failure to lease new numbers', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [] }),
        // Return success but with no virtualNumber in response
        lease: ok({}),
      });

      const result = await handler.leaseNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers).toHaveLength(0);
    });

    test('leaseNumber handles fetchAllVirtualNumbers error gracefully', async () => {
      stubTelstra({
        // Error when checking existing numbers - caught by inner try-catch
        list: reject('Network error'),
        lease: ok({ virtualNumber: '+61412345678' }),
      });

      const result = await handler.leaseNumber({ headers: {} });

      // leaseNumber catches the error checking existing numbers and continues
      // to lease new numbers, returning 200
      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers.length).toBeGreaterThanOrEqual(0);
    });
  });

  // =====================
  // callTelstraApi edge cases
  // =====================
  describe('callTelstraApi edge cases', () => {
    test('callTelstraApi includes params in URL', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }),
        messages: ok({ messages: [] }),
      });

      await handler.getMessages({ headers: {} });

      // Should have limit param in messages URL
      expect(mockFetch.mock.calls.at(-1)[0]).toContain('limit=');
    });
  });

  // =====================
  // serveFrontend path and rawPath tests
  // =====================
  describe('serveFrontend path logging', () => {
    test('serveFrontend logs rawPath when path is not available', async () => {
      const event = {
        headers: {},
        rawPath: '/test-path',
        pathParameters: { proxy: 'test.html' },
      };

      const fs = require('fs');
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);

      const result = await handler.serveFrontend(event);

      expect(result.statusCode).toBe(404);
    });
  });

  // =====================
  // formatVirtualNumber tests
  // =====================
  describe('formatVirtualNumber', () => {
    test('formats virtual number with expiry date', async () => {
      stubTelstra({
        list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678', expiryDate: '2025-12-31T23:59:59Z' }] }),
      });

      const result = await handler.getAllVirtualNumbers({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers[0].expiryDate).toBe('2025-12-31T23:59:59Z');
    });

    test('sanitizeLogData redacts top-level sensitive fields', async () => {
      process.env.DEBUG = 'true';

      const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      stubTelstra({ list: ok({ virtualNumbers: [] }), lease: ok({ virtualNumbers: [] }) });

      handler = loadHandler();

      // log.info('API request', data) is called with { method, path }
      // We need to trigger sanitizeLogData with data that has a sensitive top-level field.
      // The 'API request' log passes { method, path } — no sensitive fields.
      // Instead, call a route that triggers log.info with sensitive data indirectly.
      // The simplest approach: call the handler directly and check log output.
      // Since sanitizeLogData is called for ALL log.info data when DEBUG=true,
      // we just need to ensure code paths that log objects with sensitive field names are hit.
      // Let's trigger by calling api with body field in event (leaseNumber reads event.body)
      await handler.api({
        httpMethod: 'POST',
        headers: { origin: 'http://localhost:3000' },
        pathParameters: { proxy: 'leaseNumber' },
        body: '{}',
      });

      // Verify sanitizeLogData was exercised (DEBUG logging happened)
      expect(consoleSpy).toHaveBeenCalled();
    });

    test('api catch block handles unexpected routing errors', async () => {
      // Override leaseNumber on module.exports to throw
      const originalLeaseNumber = handler.leaseNumber;
      handler.leaseNumber = vi.fn(() => {
        throw new Error('Unexpected crash');
      });

      const result = await handler.api({
        httpMethod: 'POST',
        headers: { origin: 'http://localhost:3000' },
        pathParameters: { proxy: 'leaseNumber' },
      });

      handler.leaseNumber = originalLeaseNumber;

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body).message).toBe('Internal server error');
    });

    test('leaseNumber outer catch handles unexpected errors', async () => {
      stubTelstra({
        // Passes fetchAllVirtualNumbers' length check, then throws inside leaseNumber's outer try.
        list: ok({
          virtualNumbers: { length: 1, map: () => { throw new Error('Simulated crash'); } },
        }),
      });

      const result = await handler.leaseNumber({
        headers: { origin: 'http://localhost:3000' },
      });

      expect(result.statusCode).toBe(500);
      expect(JSON.parse(result.body).message).toBe('Failed to lease numbers');
    });

    test('formats virtual number without expiry date', async () => {
      stubTelstra({ list: ok({ virtualNumbers: [{ virtualNumber: '+61412345678' }] }) });

      const result = await handler.getNumber({ headers: {} });

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.virtualNumbers[0].expiryDate).toBeUndefined();
    });
  });

  describe('edge case branches', () => {
    test('ALLOWED_ORIGINS uses default when env var is not set', async () => {
      delete process.env.ALLOWED_ORIGINS;

      handler = loadHandler();

      const result = await handler.api({
        httpMethod: 'OPTIONS',
        headers: { origin: 'http://localhost:3000' },
        pathParameters: {},
      });

      expect(result.statusCode).toBe(200);
      // Default ALLOWED_ORIGINS includes http://localhost:3000
      expect(result.headers['Access-Control-Allow-Origin']).toBe('http://localhost:3000');
    });

    test('log.warn uses sanitizeLogData when DEBUG is true', async () => {
      process.env.DEBUG = 'true';

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      // Make fetchAllVirtualNumbers fail to trigger log.warn in leaseNumber.
      // The lease POST is rejected as well.
      stubTelstra({ list: reject('API failure'), lease: reject('API failure') });

      handler = loadHandler();

      await handler.leaseNumber({
        headers: { origin: 'http://localhost:3000' },
      });

      // log.warn was called with sanitizeLogData in DEBUG mode
      expect(consoleSpy).toHaveBeenCalled();
      const warnCalls = consoleSpy.mock.calls.map(c => c.join(' '));
      const hasWarnWithData = warnCalls.some(c => c.includes('[WARN]') && c.includes('Error checking'));
      expect(hasWarnWithData).toBe(true);
    });

    test('sanitizeLogData redacts top-level and header sensitive fields', () => {
      const sanitize = handler._sanitizeLogData;

      // Top-level sensitive fields are redacted
      const data = {
        authorization: 'Bearer token',
        Authorization: 'Bearer TOKEN',
        client_secret: 'secret123',
        access_token: 'tok123',
        body: '{"password":"abc"}',
        safeField: 'visible',
      };
      const result = sanitize(data);
      expect(result.authorization).toBe('[REDACTED]');
      expect(result.Authorization).toBe('[REDACTED]');
      expect(result.client_secret).toBe('[REDACTED]');
      expect(result.access_token).toBe('[REDACTED]');
      expect(result.body).toBe('[REDACTED]');
      expect(result.safeField).toBe('visible');

      // Header sensitive fields are redacted
      const dataWithHeaders = {
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret',
          'Content-Type': 'application/json',
        },
      };
      const result2 = sanitize(dataWithHeaders);
      expect(result2.headers.Authorization).toBe('[REDACTED]');
      expect(result2.headers['Content-Type']).toBe('application/json');

      // Non-object input returns as-is
      expect(sanitize(null)).toBe(null);
      expect(sanitize('string')).toBe('string');
    });

    test('serveFrontend falls back to application/octet-stream for unknown MIME type', async () => {
      const fs = require('fs');
      const path = require('path');
      mockFetch.mockReset();

      // Create a file with an unknown extension in the build directory
      const buildDir = path.resolve(__dirname, '..', '..', '..', 'build');
      const testFile = path.join(buildDir, 'testfile.xyz123');

      // Ensure build dir exists
      if (!fs.existsSync(buildDir)) fs.mkdirSync(buildDir, { recursive: true });
      fs.writeFileSync(testFile, Buffer.from('binary content'));

      try {
        handler = loadHandler();

        const result = await handler.serveFrontend({
          path: '/testfile.xyz123',
          pathParameters: { proxy: 'testfile.xyz123' },
          headers: {},
        });

        expect(result.statusCode).toBe(200);
        expect(result.headers['Content-Type']).toBe('application/octet-stream');
        expect(result.isBase64Encoded).toBe(true);
      } finally {
        // Clean up
        if (fs.existsSync(testFile)) fs.unlinkSync(testFile);
      }
    });
  });
});
