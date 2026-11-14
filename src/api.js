import { normalizeMessage, normalizeNumber } from './format';

const API_BASE_URL = '/api';

const readErrorData = async (response) =>
  response.json().catch(() => ({ message: response.statusText }));

// App reads err.response.data.message, so failures are thrown in this shape.
const toApiError = async (response) => ({ response: { data: await readErrorData(response) } });

const readNumbers = (data) => ({
  numbers: (data.virtualNumbers || []).map(normalizeNumber),
  maxCount: Number.isFinite(data.maxCount) ? data.maxCount : null,
});

export async function fetchVirtualNumbers() {
  const response = await fetch(`${API_BASE_URL}/virtual-numbers`);
  if (response.ok) {
    const { numbers, maxCount } = readNumbers(await response.json());
    const unexpired = numbers.filter((num) => !num.expiryDate || new Date(num.expiryDate) > new Date());
    return { numbers: unexpired, maxCount };
  }
  if (response.status === 404) {
    return { numbers: [], maxCount: null };
  }
  throw await toApiError(response);
}

export async function fetchMessages() {
  const response = await fetch(`${API_BASE_URL}/messages`);
  if (response.ok) {
    const data = await response.json();
    const messages = (data.messages || [])
      .map(normalizeMessage)
      .sort((a, b) => new Date(b.receivedAt) - new Date(a.receivedAt));
    return { messages, expired: false };
  }
  if (response.status === 410) {
    return { messages: [], expired: true };
  }
  throw await toApiError(response);
}

export async function leaseNewNumber() {
  const response = await fetch(`${API_BASE_URL}/leaseNumber`, { method: 'POST' });
  if (!response.ok) {
    throw await toApiError(response);
  }
  return readNumbers(await response.json());
}
