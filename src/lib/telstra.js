const { log } = require('./log');

const TELSTRA_API_BASE_URL = 'https://products.api.telstra.com/messaging/v3';
const TELSTRA_AUTH_URL = 'https://products.api.telstra.com/v2/oauth/token';
const TELSTRA_API_SCOPES = 'free-trial-numbers:read free-trial-numbers:write messages:read messages:write virtual-numbers:read virtual-numbers:write reports:read reports:write';

const TOKEN_EXPIRY_BUFFER_SECONDS = 60;

// Telstra returns at most 50 messages per request, oldest first unless reverse is set.
const MESSAGES_PAGE_SIZE = 50;
// Newest messages kept per number. Every number is listed at once, so this bounds both how long
// the Lambda waits on Telstra and how many cards the page renders.
const MESSAGES_PER_NUMBER = 100;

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

// Lists one number's messages newest first, so the cap drops its oldest messages rather than its latest OTPs.
const fetchNumberMessages = async (number) => {
  const messages = [];

  for (let offset = 0; offset < MESSAGES_PER_NUMBER; offset += MESSAGES_PAGE_SIZE) {
    const limit = Math.min(MESSAGES_PAGE_SIZE, MESSAGES_PER_NUMBER - offset);
    let data;
    try {
      data = await callTelstraApi('GET', '/messages', null, { filter: number, limit, offset, reverse: true });
    } catch (error) {
      // Without the first page there is nothing to show; a later page only adds older messages.
      if (offset === 0) throw error;
      log.warn(`Stopped listing a number's messages at offset ${offset}: ${error.message}`);
      break;
    }

    const batch = data?.messages || [];
    messages.push(...batch);
    if (batch.length < limit) break;
  }

  return messages;
};

// Telstra's message list spans the whole account, so each number is listed on its own and a busy
// number cannot crowd the others out. Fails only when no number could be listed.
const fetchRecentMessages = async (numbers) => {
  const results = await Promise.allSettled(numbers.map(fetchNumberMessages));
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length > 0 && failures.length === results.length) throw failures[0].reason;
  failures.forEach(({ reason }) => log.warn(`Skipped a number's messages: ${reason.message}`));

  // A message can come back twice: under both numbers when one leased number texts another, or
  // on a number's next page when a new message arrives mid-listing and pushes the rest down a place.
  const seenIds = new Set();
  return results
    .flatMap((result) => (result.status === 'fulfilled' ? result.value : []))
    .filter((message) => {
      if (!message.messageId) return true;
      if (seenIds.has(message.messageId)) return false;
      seenIds.add(message.messageId);
      return true;
    });
};

module.exports = { callTelstraApi, fetchAllVirtualNumbers, fetchRecentMessages };
