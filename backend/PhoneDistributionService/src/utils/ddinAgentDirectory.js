const DEFAULT_URL = 'https://core-api.ddin.rw/v1/agency/thirdpartyagency/services/ddin/agents/list';

let cache = null;
let requestInFlight = null;

function normalize(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function configuredCacheMs() {
  const value = Number.parseInt(process.env.DDIN_AGENT_ID_CACHE_MS || '300000', 10);
  return Number.isSafeInteger(value) && value >= 30000 && value <= 3600000 ? value : 300000;
}

async function fetchAgentRows() {
  if (cache && Date.now() - cache.fetchedAt < configuredCacheMs()) return cache.rows;
  if (requestInFlight) return requestInFlight;

  requestInFlight = (async () => {
    const url = String(process.env.DDIN_AGENT_ID_LOOKUP_URL || DEFAULT_URL).trim();
    const headers = { accept: 'application/json' };
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`DDIN agent lookup returned HTTP ${response.status}.`);
    const payload = await response.json();
    if (payload?.success === false || !Array.isArray(payload?.data)) {
      throw new Error('DDIN agent lookup returned an unsupported response.');
    }

    const rows = payload.data.filter((row) => row && row.id !== undefined && row.id !== null && String(row.id).trim() && String(row.name || '').trim());
    cache = { rows, fetchedAt: Date.now() };
    return rows;
  })();

  try {
    return await requestInFlight;
  } finally {
    requestInFlight = null;
  }
}

function codeFields(row) {
  return [row.agentCode, row.agent_code, row.code, row.username, row.loginName, row.login, row.agentUsername]
    .map(normalize)
    .filter(Boolean);
}

async function resolveDdinAgentId({ agentCode, agentName, agentUsername }) {
  const rows = await fetchAgentRows();
  const suppliedCodes = new Set([normalize(agentCode), normalize(agentUsername)].filter(Boolean));
  const codeMatches = rows.filter((row) => codeFields(row).some((value) => suppliedCodes.has(value)));
  if (codeMatches.length === 1) return { id: String(codeMatches[0].id), matchedBy: 'code' };
  if (codeMatches.length > 1) return { id: null, reason: 'The agent code matches more than one DDIN agent.' };

  const targetName = normalize(agentName);
  const nameMatches = rows.filter((row) => normalize(row.name) === targetName);
  if (nameMatches.length === 1) return { id: String(nameMatches[0].id), matchedBy: 'name' };
  if (!nameMatches.length) return { id: null, reason: 'No DDIN agent matches the notification agent name.' };
  return { id: null, reason: 'The notification agent name matches more than one DDIN agent.' };
}

module.exports = { resolveDdinAgentId };
