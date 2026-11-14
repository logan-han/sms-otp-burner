const { log } = require('./log');

const TELSTRA_API_BASE_URL = 'https://products.api.telstra.com/messaging/v3';
const TELSTRA_AUTH_URL = 'https://products.api.telstra.com/v2/oauth/token';
const TELSTRA_API_SCOPES = 'free-trial-numbers:read free-trial-numbers:write messages:read messages:write virtual-numbers:read virtual-numbers:write reports:read reports:write';

const TOKEN_EXPIRY_BUFFER_SECONDS = 60;

let accessToken = null;
let tokenExpiryTime = null;

const getTelstraAccessToken = async () => {
  if (accessToken && tokenExpiryTime && Date.now() < tokenExpiryTime) {
    return accessToken;
  }

  log.info('Fetching new Telstra API access token');

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: process.env.TELSTRA_CLIENT_ID,
    client_secret: process.env.TELSTRA_CLIENT_SECRET,
    scope: TELSTRA_API_SCOPES,
  });

  const response = await fetch(TELSTRA_AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    accessToken = null;
    tokenExpiryTime = null;
    throw new Error('Failed to authenticate with Telstra API');
  }

  const data = await response.json();
  accessToken = data.access_token;
  tokenExpiryTime = Date.now() + (data.expires_in - TOKEN_EXPIRY_BUFFER_SECONDS) * 1000;

  log.info('Successfully obtained Telstra API access token');
  return accessToken;
};

const callTelstraApi = async (method, endpoint, body = null, params = null) => {
  const token = await getTelstraAccessToken();

  let url = `${TELSTRA_API_BASE_URL}${endpoint}`;
  if (params) {
    url += `?${new URLSearchParams(params).toString()}`;
  }

  const options = {
    method: method.toUpperCase(),
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Content-Language': 'en-au',
    },
  };

  if (body && method.toUpperCase() !== 'GET') {
    options.body = JSON.stringify(body);
  }

  const response = await fetch(url, options);

  if (!response.ok) {
    const error = new Error(`Telstra API error: ${response.status}`);
    error.status = response.status;
    try {
      error.data = await response.json();
    } catch {
      error.data = null;
    }
    throw error;
  }

  return response.json();
};

const fetchAllVirtualNumbers = async () => {
  try {
    const data = await callTelstraApi('GET', '/virtual-numbers');
    if (data && data.virtualNumbers && data.virtualNumbers.length > 0) {
      return data.virtualNumbers;
    }
    return [];
  } catch (error) {
    log.error('Failed to fetch virtual numbers', error);
    throw error;
  }
};

module.exports = { callTelstraApi, fetchAllVirtualNumbers };
