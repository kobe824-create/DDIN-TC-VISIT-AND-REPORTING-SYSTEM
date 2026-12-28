const express = require('express');
const router = express.Router();
const prisma = require('../utils/prisma');
const { movementTimestamp, hasAssignedVenue, movementStatusForAgent } = require('../../../shared/agent-movement-status');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { coverageState, latestQualifiedVisits } = require('../../../shared/visit-coverage');
const { isTransferRecipientExcluded } = require('../../../shared/transfer-routing');

async function visitScope(user) {
  if (!['ADMIN', 'MANAGER'].includes(user.role)) {
    const assignments = await prisma.tcTerritoryAssignment.findMany({ where: { tcId: user.id, isActive: true }, select: { territoryId: true } });
    return { territoryId: { in: assignments.map(({ territoryId }) => territoryId) } };
  }
  if (user.role === 'CHAMPION') return { agent: { championId: user.id } };
  return {};
}

function dateFilter(fromDate, toDate) {
  if (!fromDate && !toDate) return undefined;
  const filter = {};
  if (fromDate) filter.gte = new Date(`${fromDate}T00:00:00.000+02:00`);
  if (toDate) {
    const exclusiveEnd = new Date(`${toDate}T00:00:00.000+02:00`);
    exclusiveEnd.setUTCDate(exclusiveEnd.getUTCDate() + 1);
    filter.lt = exclusiveEnd;
  }
  return filter;
}

function kigaliDateKey(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Kigali', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addCalendarDays(dateKey, amount) {
  const date = new Date(`${dateKey}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function kigaliDayRange(dateKey) {
  // Rwanda is UTC+02:00 year-round; day filters should follow the users' local calendar day.
  const start = new Date(`${dateKey}T00:00:00.000+02:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { gte: start, lt: end };
}

function validDateKey(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function selectedDateWindow(fromValue, toValue, todayKey) {
  const toDate = toValue || todayKey;
  const fromDate = fromValue || `${toDate.slice(0, 7)}-01`;
  if (!validDateKey(fromDate) || !validDateKey(toDate) || fromDate > toDate || toDate > todayKey) {
    return { error: 'Choose a valid date range ending today or earlier.' };
  }
  const days = Math.floor((new Date(`${toDate}T00:00:00Z`) - new Date(`${fromDate}T00:00:00Z`)) / 86400000) + 1;
  if (days > 366) return { error: 'Choose a date range of 366 days or less.' };
  return { fromDate, toDate, range: { ...kigaliDayRange(fromDate), lt: kigaliDayRange(addCalendarDays(toDate, 1)).lt } };
}

function serializableRange(range) {
  return {
    fromDate: range.gte.toISOString(),
    toDate: new Date(range.lt.getTime() - 1).toISOString(),
  };
}

function csvCell(value) {
  const text = value == null ? '' : String(value);
  return `"${text.replaceAll('"', '""')}"`;
}

function locationRosterCsvCell(value) {
  let text = value == null ? '' : String(value);
  const isNumber = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text);
  if (!isNumber && /^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return csvCell(text);
}

const DDIN_REPORTS_BASE_URL = (process.env.DDIN_REPORTS_API_BASE_URL
  || 'https://core-api.ddin.rw/v1/agency/thirdpartyagency/services/reports').replace(/\/$/, '');
const DDIN_AGENT_LIST_URL = process.env.DDIN_AGENT_LIST_API_URL || `${DDIN_REPORTS_BASE_URL}/agents/list`;

router.get('/admin-inbox/state', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const states = await prisma.adminInboxRequestState.findMany({
      where: { adminId: req.user.id },
      select: { requestKey: true, readAt: true, acknowledgedAt: true },
    });
    res.json(states);
  } catch (error) {
    console.error('Admin inbox state load failed:', error.code || error.name);
    res.status(500).json({ error: 'Could not load request inbox state.' });
  }
});

router.post('/admin-inbox/state', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const action = String(req.body.action || '').toUpperCase();
    const keys = [...new Set(Array.isArray(req.body.requestKeys) ? req.body.requestKeys.map((key) => String(key || '').trim()) : [])];
    if (!['READ', 'ACKNOWLEDGE'].includes(action)) return res.status(400).json({ error: 'Choose read or acknowledge.' });
    if (!keys.length || keys.length > 500 || keys.some((key) => !key || key.length > 220)) {
      return res.status(400).json({ error: 'Choose between 1 and 500 valid inbox items.' });
    }
    const now = new Date();
    await prisma.$transaction(keys.map((requestKey) => prisma.adminInboxRequestState.upsert({
      where: { adminId_requestKey: { adminId: req.user.id, requestKey } },
      create: { adminId: req.user.id, requestKey, readAt: now, ...(action === 'ACKNOWLEDGE' ? { acknowledgedAt: now } : {}) },
      update: { readAt: now, ...(action === 'ACKNOWLEDGE' ? { acknowledgedAt: now } : {}) },
    })));
    res.json({ updated: keys.length, action, at: now });
  } catch (error) {
    console.error('Admin inbox state update failed:', error.code || error.name);
    res.status(500).json({ error: 'Could not update request inbox state.' });
  }
});
const DDIN_DEPOSITS_URL = process.env.DDIN_AGENT_DEPOSITS_API_URL || `${DDIN_REPORTS_BASE_URL}/float/manual-deposit/per-agent`;
const DDIN_BALANCE_URL = process.env.DDIN_FLOAT_BALANCE_API_URL || `${DDIN_REPORTS_BASE_URL}/float/balance`;
const IREMBO_ACTIVITY_FEED_URL = String(process.env.IREMBO_ACTIVITY_FEED_URL || '').trim();
const DDIN_AGENT_LIST_CACHE_MS = Math.max(30000, Number.parseInt(process.env.DDIN_AGENT_LIST_CACHE_MS || '300000', 10));
let ddinDataCache = null;
let ddinDataRequest = null;
let iremboActivityCache = null;
let iremboActivityRequest = null;

const normalizeDistrictName = (value) => String(value || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');
const numberOrZero = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
};
const ACTIVITY_LEVELS = [
  { name: 'Active', minimum: 80, maximum: null, range: '80+ transactions' },
  { name: 'Transacting', minimum: 30, maximum: 79, range: '30–79 transactions' },
  { name: 'Dormant', minimum: 1, maximum: 29, range: '1–29 transactions' },
  { name: 'Inactive', minimum: 0, maximum: 0, range: '0 transactions' },
];

function pickFeedValue(row, fieldNames) {
  const fields = new Map(Object.entries(row || {}).map(([name, value]) => [name.trim().toLocaleLowerCase().replace(/[ _-]+/g, ''), value]));
  for (const name of fieldNames) {
    const value = fields.get(name.toLocaleLowerCase().replace(/[ _-]+/g, ''));
    if (value != null) return value;
  }
  return null;
}

function classifyTransactionActivity(value) {
  const normalized = String(value ?? '').replaceAll(',', '').trim();
  const count = normalized === '' ? 0 : numberOrZero(normalized);
  if (count >= 80) return 'Active';
  if (count >= 30) return 'Transacting';
  if (count >= 1) return 'Dormant';
  return 'Inactive';
}

function getIremboActivityLevels() { return ACTIVITY_LEVELS.map(({ name, range }) => ({ name, range })); }

function parseIremboFeedRows(payload) {
  if (payload?.success === false) throw new Error('The Irembo activity feed reported an unsuccessful response.');
  if (Array.isArray(payload)) {
    if (payload.length && payload.some((item) => Array.isArray(item?.rows))) {
      return payload.flatMap((item) => Array.isArray(item.rows) ? item.rows : []);
    }
    return payload;
  }
  for (const key of ['rows', 'data', 'records', 'results', 'agents', 'items']) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  if (payload && typeof payload === 'object') return [payload];
  throw new Error('The Irembo activity feed returned an unsupported response.');
}

function normalizeRwandaPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('250')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return /^7\d{8}$/.test(digits) ? `+250${digits}` : '';
}

function normalizePhoneField(value) {
  const raw = String(value || '').trim();
  const rwandaNumber = normalizeRwandaPhone(raw);
  if (rwandaNumber) return rwandaNumber;
  if (!/^(?:\+|00)/.test(raw)) return '';
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length < 8 || digits.length > 15) return '';
  return `+${digits}`;
}

async function fetchIremboActivityData(forceRefresh = false) {
  if (!IREMBO_ACTIVITY_FEED_URL) throw new Error('IREMBO_ACTIVITY_FEED_URL is not configured.');
  if (!forceRefresh && iremboActivityCache && Date.now() - iremboActivityCache.cachedAt < DDIN_AGENT_LIST_CACHE_MS) {
    return { ...iremboActivityCache, stale: false };
  }
  if (iremboActivityRequest) return iremboActivityRequest;
  iremboActivityRequest = (async () => {
    try {
      const response = await fetch(IREMBO_ACTIVITY_FEED_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new Error('The Irembo activity feed returned HTTP ' + response.status + '.');
      const rows = parseIremboFeedRows(await response.json());
      const agents = rows.map((row, index) => {
        const rawCount = pickFeedValue(row, ['Total Transactions', 'Transactions', 'Transaction Count', 'Txn Count']);
        const normalized = String(rawCount ?? '').replaceAll(',', '').trim();
        const transactionCount = normalized === '' ? 0 : Math.max(0, Math.trunc(numberOrZero(normalized)));
        const agentId = String(pickFeedValue(row, ['Agent ID', 'Agent Code', 'Agent Number', 'Code', 'ID', 'Username', 'Login Name']) || '').trim();
        const firstName = String(pickFeedValue(row, ['First Name', 'Firstname']) || '').trim();
        const lastName = String(pickFeedValue(row, ['Last Name', 'Lastname', 'Surname']) || '').trim();
        const phoneField = pickFeedValue(row, ['Phone Number', 'Phone', 'Telephone', 'Mobile Number', 'Mobile', 'Contact Number', 'Contact', 'MSISDN']);
        return {
          id: agentId || `irembo-${index}`,
          agentId,
          name: String(pickFeedValue(row, ['Agent Name', 'Full Name', 'Name']) || [firstName, lastName].filter(Boolean).join(' ') || agentId || 'Irembo agent').trim(),
          phoneNumber: normalizePhoneField(phoneField) || normalizeRwandaPhone(agentId),
          province: String(pickFeedValue(row, ['Province']) || '').trim(),
          district: String(pickFeedValue(row, ['District']) || '').trim(),
          sector: String(pickFeedValue(row, ['Sector']) || '').trim(),
          cell: String(pickFeedValue(row, ['Cell']) || '').trim(),
          village: String(pickFeedValue(row, ['Village']) || '').trim(),
          businessName: String(pickFeedValue(row, ['Business Name', 'Business']) || '').trim(),
          registrationDate: pickFeedValue(row, ['Registration Date', 'Registered At', 'Created At']) || null,
          activityDate: pickFeedValue(row, ['Transaction Date', 'Activity Date', 'Last Transaction Date', 'Report Date']) || null,
          franchisee: String(pickFeedValue(row, ['Franchisee', 'Business Category', 'Business Type']) || '').trim(),
          transactionCount,
          activityStatus: classifyTransactionActivity(transactionCount),
        };
      });
      iremboActivityCache = { agents, fetchedAt: new Date().toISOString(), cachedAt: Date.now() };
      return { ...iremboActivityCache, stale: false };
    } catch (error) {
      if (iremboActivityCache) return { ...iremboActivityCache, stale: true };
      throw error;
    } finally {
      iremboActivityRequest = null;
    }
  })();
  return iremboActivityRequest;
}

function getIremboActivitySummary(agents, fetchedAt, stale) {
  const byStatus = Object.fromEntries(ACTIVITY_LEVELS.map(({ name }) => [name, 0]));
  const districts = new Map();
  const franchisees = new Map();
  let totalTransactions = 0;
  for (const agent of agents) {
    byStatus[agent.activityStatus] = (byStatus[agent.activityStatus] || 0) + 1;
    totalTransactions += agent.transactionCount;
    const districtName = agent.district || 'Unknown';
    const district = districts.get(districtName) || { name: districtName, total: 0, totalTransactions: 0 };
    district.total += 1;
    district.totalTransactions += agent.transactionCount;
    district[agent.activityStatus] = (district[agent.activityStatus] || 0) + 1;
    districts.set(districtName, district);
    const franchisee = agent.franchisee || 'Unspecified';
    franchisees.set(franchisee, (franchisees.get(franchisee) || 0) + 1);
  }
  return {
    totalAgents: agents.length,
    totalTransactions,
    averageTransactions: agents.length ? Number((totalTransactions / agents.length).toFixed(1)) : 0,
    byStatus,
    activityLevels: getIremboActivityLevels(),
    byDistrict: [...districts.values()].sort((a, b) => b.total - a.total).slice(0, 10),
    byFranchisee: [...franchisees.entries()].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total).slice(0, 8),
    filters: getNetworkFilterOptions(agents),
    fetchedAt,
    stale,
    source: 'Irembo transaction feed',
  };
}

const normalizedFilter = (value) => String(value || '').trim().toLocaleLowerCase().replace(/\s+/g, ' ');
const provinceAliases = new Map([
  ['east', 'eastern province'], ['eastern', 'eastern province'], ['eastern province', 'eastern province'],
  ['north', 'northern province'], ['northern', 'northern province'], ['northern province', 'northern province'],
  ['south', 'southern province'], ['southern', 'southern province'], ['southern province', 'southern province'],
  ['west', 'western province'], ['western', 'western province'], ['western province', 'western province'],
  ['kigali', 'kigali city'], ['kigali city', 'kigali city'],
]);
function normalizedNetworkLocation(field, value) {
  const normalized = normalizedFilter(value);
  return field === 'province' ? (provinceAliases.get(normalized) || normalized) : normalized;
}
function displayNetworkLocation(field, value) {
  const text = String(value || '').trim();
  if (field === 'province') {
    const canonical = provinceAliases.get(normalizedFilter(text));
    if (canonical) return canonical.replace(/\b\w/g, (letter) => letter.toLocaleUpperCase());
  }
  return text;
}
async function assignedTcFilterLocations(user) {
  if (user.role !== 'TC') return [];
  const assignments = await prisma.tcTerritoryAssignment.findMany({
    where: { tcId: user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } },
    select: { territory: { select: { name: true, parent: { select: { name: true } } } } },
  });
  return assignments.map(({ territory }) => ({ province: territory.parent?.name || '', district: territory.name }));
}
function getNetworkFilterOptions(agents, additionalLocations = []) {
  const rows = [...agents, ...additionalLocations];
  const unique = (field) => {
    const values = new Map();
    for (const row of rows) {
      const value = displayNetworkLocation(field, row[field]);
      const key = normalizedNetworkLocation(field, value);
      if (!value || !key) continue;
      if (!values.has(key) || (field === 'province' && provinceAliases.has(normalizedFilter(value)))) values.set(key, value);
    }
    return [...values.values()].sort((a, b) => a.localeCompare(b));
  };
  const locations = new Map();
  for (const agent of rows) {
    const row = Object.fromEntries(['province', 'district', 'sector', 'cell', 'village'].map((field) => [field, displayNetworkLocation(field, agent[field])]));
    const key = ['province', 'district', 'sector', 'cell', 'village'].map((field) => normalizedNetworkLocation(field, row[field])).join('\u0000');
    locations.set(key, row);
  }
  return { provinces: unique('province'), districts: unique('district'), sectors: unique('sector'), cells: unique('cell'), villages: unique('village'), locations: [...locations.values()] };
}

function filterNetworkAgents(agents, query = {}) {
  const filters = ['province', 'district', 'sector', 'cell', 'village'];
  return agents.map((agent) => {
    const fromDate = String(query.fromDate || '');
    const toDate = String(query.toDate || '');
    if (!fromDate && !toDate) return agent;
    const datedDeposits = Array.isArray(agent.datedDepositActivity) ? agent.datedDepositActivity.filter((row) => row.date) : [];
    if (datedDeposits.length) {
      const rows = datedDeposits.filter((row) => (!fromDate || row.date >= fromDate) && (!toDate || row.date <= toDate));
      const byBank = new Map();
      for (const row of rows) {
        const current = byBank.get(row.bankUsed) || { bankUsed: row.bankUsed, depositCount: 0, totalDeposited: 0 };
        current.depositCount += row.depositCount;
        current.totalDeposited += row.totalDeposited;
        byBank.set(row.bankUsed, current);
      }
      const reportedDepositCount = rows.reduce((sum, row) => sum + row.depositCount, 0);
      return {
        ...agent,
        reportedDepositCount,
        activityStatus: classifyMoolaActivity(reportedDepositCount),
        hasDeposited: reportedDepositCount > 0,
        totalDeposited: rows.reduce((sum, row) => sum + row.totalDeposited, 0),
        depositActivity: [...byBank.values()],
      };
    }
    return agent;
  }).filter((agent) => {
    for (const field of filters) {
      const selected = normalizedNetworkLocation(field, query[field]);
      if (selected && normalizedNetworkLocation(field, agent[field]) !== selected) return false;
    }
    const fromDate = String(query.fromDate || '');
    const toDate = String(query.toDate || '');
    if (fromDate || toDate) {
      if (Array.isArray(agent.datedDepositActivity) && agent.datedDepositActivity.some((row) => row.date)) return true;
      const rawDate = agent.activityDate || agent.registrationDate;
      const date = rawDate ? new Date(rawDate) : null;
      if (!date || Number.isNaN(date.getTime())) return false;
      const key = date.toISOString().slice(0, 10);
      if (fromDate && key < fromDate) return false;
      if (toDate && key > toDate) return false;
    }
    return true;
  });
}

async function getPerformanceSnapshot(agents, user) {
  const activeAgents = agents.filter((agent) => agent.activityStatus === 'Active');
  const rankedAgents = [...agents].sort((a, b) => b.transactionCount - a.transactionCount || a.name.localeCompare(b.name));
  if (user.role === 'TC') {
    return {
      kind: 'agents',
      best: rankedAgents.slice(0, 8),
      needsAttention: [...rankedAgents].reverse().slice(0, 8),
    };
  }
  const assignments = await prisma.tcTerritoryAssignment.findMany({
    where: { isActive: true, tc: { is: { role: 'TC', isActive: true } }, territory: { is: { type: 'DISTRICT', isActive: true } } },
    select: { tcId: true, tc: { select: { firstName: true, lastName: true, username: true } }, territory: { select: { name: true } } },
  });
  const byTc = new Map();
  for (const assignment of assignments) {
    const key = assignment.tcId;
    const row = byTc.get(key) || { id: key, name: [assignment.tc.firstName, assignment.tc.lastName].filter(Boolean).join(' ') || assignment.tc.username, districts: new Set(), activeAgents: 0, totalAgents: 0 };
    const district = normalizedFilter(assignment.territory.name);
    const alreadyCountedDistrict = [...row.districts].some((name) => normalizedFilter(name) === district);
    row.districts.add(assignment.territory.name);
    if (!alreadyCountedDistrict) {
      const districtAgents = agents.filter((agent) => normalizedFilter(agent.district) === district);
      row.totalAgents += districtAgents.length;
      row.activeAgents += districtAgents.filter((agent) => agent.activityStatus === 'Active').length;
    }
    byTc.set(key, row);
  }
  const territories = [...byTc.values()].map((row) => ({ ...row, districts: [...row.districts] }))
    .sort((a, b) => b.activeAgents - a.activeAgents || a.name.localeCompare(b.name));
  return {
    kind: 'territories',
    territories,
    activeAgents: activeAgents.length,
    best: rankedAgents.slice(0, 8),
    needsAttention: [...rankedAgents].reverse().slice(0, 8),
  };
}

function queryMatchesAgent(agent, query = {}) {
  const status = String(query.status || '').trim().toLocaleLowerCase();
  const search = String(query.search || '').trim().toLocaleLowerCase();
  if (status && agent.activityStatus.toLocaleLowerCase() !== status) return false;
  if (search && ![agent.name, agent.agentId, agent.phoneNumber, agent.district, agent.sector, agent.cell, agent.village, agent.franchisee]
    .some((value) => String(value || '').toLocaleLowerCase().includes(search))) return false;
  return true;
}

function sortNetworkAgents(agents, query = {}) {
  const allowedSorts = new Set(['transactions', 'name', 'activity', 'registrationDate']);
  const sortBy = allowedSorts.has(String(query.sortBy || '')) ? String(query.sortBy) : 'transactions';
  const direction = String(query.sortDirection || '').toLowerCase() === 'asc' ? 1 : -1;
  const activityRank = { Inactive: 0, Dormant: 1, Transacting: 2, Active: 3 };
  const value = (agent) => {
    if (sortBy === 'transactions') return Number(agent.transactionCount ?? agent.reportedDepositCount ?? 0);
    if (sortBy === 'activity') return activityRank[agent.activityStatus] ?? -1;
    if (sortBy === 'registrationDate') return agent.registrationDate ? new Date(agent.registrationDate).getTime() || 0 : 0;
    return String(agent.name || agent.loginName || agent.agentId || '').toLocaleLowerCase();
  };
  return [...agents].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    const comparison = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
    return comparison * direction || String(left.id).localeCompare(String(right.id));
  });
}

function exportNetworkAgentsCsv(res, agents, network) {
  const headers = ['Agent name', 'Agent ID', 'Phone', 'Activity status', 'Transactions', 'Province', 'District', 'Sector', 'Cell', 'Village', 'Registered'];
  const rows = agents.map((agent) => [
    agent.name || agent.loginName || '', agent.agentId || agent.loginName || '', agent.phoneNumber || agent.phone || '',
    agent.activityStatus || '', agent.transactionCount ?? agent.reportedDepositCount ?? 0,
    agent.province || '', agent.district || '', agent.sector || '', agent.cell || '', agent.village || '', agent.registrationDate || '',
  ]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${network.toLocaleLowerCase()}-agents.csv"`);
  res.send([headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n'));
}

async function exportNetworkAgentLocationRosterCsv(res, agents, network) {
  const territoryIds = [...new Set(agents.map((agent) => agent.fieldLocation?.territoryId || agent.localTerritoryId).filter(Boolean))];
  const assignments = territoryIds.length ? await prisma.tcTerritoryAssignment.findMany({
    where: {
      isActive: true,
      territoryId: { in: territoryIds },
      tc: { is: { role: 'TC', isActive: true } },
    },
    select: { territoryId: true, tc: { select: { firstName: true, lastName: true, username: true } } },
    orderBy: [{ territoryId: 'asc' }, { tc: { firstName: 'asc' } }, { tc: { lastName: 'asc' } }],
  }) : [];
  const tcNamesByTerritory = new Map();
  for (const assignment of assignments) {
    const name = [assignment.tc.firstName, assignment.tc.lastName].filter(Boolean).join(' ').trim() || assignment.tc.username;
    if (!name) continue;
    const names = tcNamesByTerritory.get(assignment.territoryId) || [];
    if (!names.includes(name)) names.push(name);
    tcNamesByTerritory.set(assignment.territoryId, names);
  }

  const headers = [
    'Agent names', 'Agent contacts', 'Agent TCs', 'Agent province', 'Agent district',
    'Agent sector', 'Agent cell', 'Agent village', 'Agent venue', 'Agent address',
    'Agent latitude', 'Agent longitude', 'GPS accuracy', 'Location verified', 'Agent ID', 'Franchise',
  ];
  const rows = agents.map((agent) => {
    const location = agent.fieldLocation || {};
    const hasFieldRecordLocation = network === 'irembo' ? Boolean(agent.localAgentId) : Boolean(agent.fieldLocation);
    const territoryId = location.territoryId || agent.localTerritoryId || '';
    const province = hasFieldRecordLocation && location.province !== undefined ? location.province : agent.province || '';
    const district = hasFieldRecordLocation ? location.district || '' : agent.district || '';
    const sector = hasFieldRecordLocation ? location.sector || '' : agent.sector || '';
    const cell = hasFieldRecordLocation ? location.cell || '' : agent.cell || '';
    const village = hasFieldRecordLocation ? location.village || '' : agent.village || '';
    const venue = hasFieldRecordLocation
      ? location.venue || ''
      : network === 'moola-plus' ? (agent.city || '') : (agent.businessName || '');
    const locationVerified = hasFieldRecordLocation && location.locationVerified != null
      ? (location.locationVerified ? 'Yes' : 'No')
      : '';
    return [
      agent.name || agent.loginName || '', agent.phoneNumber || agent.phone || '',
      (tcNamesByTerritory.get(territoryId) || []).join('; '), province, district,
      sector, cell, village, venue, hasFieldRecordLocation ? location.address || '' : '',
      hasFieldRecordLocation && location.latitude != null ? location.latitude : '',
      hasFieldRecordLocation && location.longitude != null ? location.longitude : '',
      hasFieldRecordLocation && location.accuracy != null ? location.accuracy : '',
      locationVerified, agent.agentId || agent.loginName || '', network === 'irembo' ? 'Irembo' : 'Moola Plus',
    ];
  });
  const networkSlug = network === 'irembo' ? 'irembo' : 'moola-plus';
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${networkSlug}-agent-location-roster.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(`\uFEFF${[headers, ...rows].map((row) => row.map(locationRosterCsvCell).join(',')).join('\r\n')}`);
}

async function filterMoolaAgentsByAreaIds(agents, query = {}) {
  const filters = ['provinceId', 'territoryId', 'sectorId', 'cellId', 'villageId'];
  if (!filters.some((field) => String(query[field] || '').trim())) return agents;
  const territories = await prisma.territory.findMany({ where: { isActive: true }, select: { id: true, name: true, type: true, parentId: true } });
  const byId = new Map(territories.map((row) => [row.id, row]));
  const children = new Map();
  for (const row of territories) children.set(`${row.type}:${row.parentId || ''}:${normalizeDistrictName(row.name)}`, row);
  const child = (type, parentId, name) => children.get(`${type}:${parentId || ''}:${normalizeDistrictName(name)}`) || null;
  const normalizedFilterValue = Object.fromEntries(filters.map((field) => [field, String(query[field] || '').trim()]));
  return agents.filter((agent) => {
    const location = agent.fieldLocation || {};
    const provinceName = agent.province || '';
    const province = territories.find((row) => row.type === 'PROVINCE' && normalizeDistrictName(row.name) === normalizeDistrictName(provinceName));
    const district = byId.get(location.territoryId)
      || territories.find((row) => row.type === 'DISTRICT' && normalizeDistrictName(row.name) === normalizeDistrictName(agent.district) && (!province || row.parentId === province.id));
    const sector = byId.get(location.sectorId) || (district && child('SECTOR', district.id, location.sector || agent.sector));
    const cell = byId.get(location.cellId) || (sector && child('CELL', sector.id, location.cell || agent.cell));
    const village = byId.get(location.villageId) || (cell && child('VILLAGE', cell.id, location.village || agent.village));
    const actual = {
      provinceId: district ? byId.get(district.parentId)?.id || '' : '',
      territoryId: district?.id || '', sectorId: sector?.id || '', cellId: cell?.id || '', villageId: village?.id || '',
    };
    return filters.every((field) => !normalizedFilterValue[field] || actual[field] === normalizedFilterValue[field]);
  });
}

function classifyMoolaActivity(depositCount) {
  const count = numberOrZero(depositCount);
  if (count >= 80) return 'Active';
  if (count >= 30) return 'Transacting';
  if (count >= 1) return 'Dormant';
  return 'Inactive';
}

async function getDdinRows(url, headers) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error('The DDIN registry returned HTTP ' + response.status + '.');
  const payload = await response.json();
  if (payload?.success === false) throw new Error('The DDIN registry reported an unsuccessful response.');
  if (!Array.isArray(payload?.data)) throw new Error('The DDIN registry returned an unsupported response.');
  return payload.data;
}

async function fetchDdinAgentData(forceRefresh = false) {
  if (!forceRefresh && ddinDataCache && Date.now() - ddinDataCache.cachedAt < DDIN_AGENT_LIST_CACHE_MS) {
    return { ...ddinDataCache, stale: false };
  }
  if (ddinDataRequest) return ddinDataRequest;

  ddinDataRequest = (async () => {
    try {
      const headers = { accept: 'application/json' };
      const apiKey = String(process.env.DDIN_API_KEY || '').trim();
      if (apiKey) headers.authorization = 'Bearer ' + apiKey;
      const [registryRows, depositRows, balanceRows] = await Promise.all([
        getDdinRows(DDIN_AGENT_LIST_URL, headers),
        getDdinRows(DDIN_DEPOSITS_URL, headers),
        getDdinRows(DDIN_BALANCE_URL, headers),
      ]);

      const depositsByLogin = new Map();
      for (const deposit of depositRows) {
        const key = String(deposit?.username || '').trim().toLocaleLowerCase();
        if (!key) continue;
        const current = depositsByLogin.get(key) || { depositCount: 0, totalDeposited: 0, activity: new Map(), datedActivity: [] };
        const depositCount = numberOrZero(deposit?.countDeposit);
        const totalAmount = numberOrZero(deposit?.totalAmount);
        const rawDate = deposit?.transactionDate || deposit?.depositDate || deposit?.date || deposit?.createdAt || deposit?.reportDate;
        const date = rawDate && !Number.isNaN(new Date(rawDate).getTime()) ? new Date(rawDate).toISOString().slice(0, 10) : null;
        current.depositCount += depositCount;
        current.totalDeposited += totalAmount;
        const bankUsed = String(deposit?.bankUsed || 'Other').trim() || 'Other';
        const bankRow = current.activity.get(bankUsed) || { bankUsed, depositCount: 0, totalDeposited: 0 };
        bankRow.depositCount += depositCount;
        bankRow.totalDeposited += totalAmount;
        current.activity.set(bankUsed, bankRow);
        if (date) current.datedActivity.push({ date, bankUsed, depositCount, totalDeposited: totalAmount });
        depositsByLogin.set(key, current);
      }

      const agents = registryRows.map((row) => {
        const loginName = String(row?.loginName || '').trim();
        const deposit = depositsByLogin.get(loginName.toLocaleLowerCase()) || { depositCount: 0, totalDeposited: 0, activity: new Map(), datedActivity: [] };
        const depositCount = Math.max(0, Math.trunc(deposit.depositCount));
        return {
          id: String(row?.id ?? loginName),
          loginName,
          name: String(row?.name || loginName || 'Agent'),
          phone: String(row?.phone || ''),
          province: String(row?.province || ''),
          district: String(row?.district || ''),
          sector: String(row?.sector || ''),
          cell: String(row?.cell || ''),
          village: String(row?.village || ''),
          city: String(row?.city || ''),
          businessType: String(row?.businessType || ''),
          agentCategory: String(row?.agentCategory || ''),
          gender: String(row?.gender || ''),
          registrationDate: row?.registrationDate || null,
          reportedDepositCount: depositCount,
          activityStatus: classifyMoolaActivity(depositCount),
          hasDeposited: depositCount > 0,
          totalDeposited: deposit.totalDeposited,
          depositActivity: [...deposit.activity.values()],
          datedDepositActivity: deposit.datedActivity,
        };
      });

      ddinDataCache = {
        agents,
        balanceRows: balanceRows.map((row) => ({ accountName: String(row?.accountName || ''), balance: numberOrZero(row?.balance) })),
        fetchedAt: new Date().toISOString(),
        cachedAt: Date.now(),
      };
      return { ...ddinDataCache, stale: false };
    } catch (error) {
      if (ddinDataCache) return { ...ddinDataCache, stale: true };
      throw error;
    } finally {
      ddinDataRequest = null;
    }
  })();
  return ddinDataRequest;
}

async function allowedNetworkDistricts(user) {
  if (user.role === 'TC') {
    const assignments = await prisma.tcTerritoryAssignment.findMany({
      where: { tcId: user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } },
      select: { territory: { select: { name: true } } },
    });
    return new Set(assignments.map(({ territory }) => normalizeDistrictName(territory.name)));
  }
  if (user.role === 'CHAMPION') {
    const assignedDistricts = await prisma.agent.findMany({
      where: { championId: user.id, isDemo: false, territory: { is: { type: 'DISTRICT', isActive: true } } },
      select: { territoryId: true, territory: { select: { name: true } } },
      distinct: ['territoryId'],
    });
    return new Set(assignedDistricts.map(({ territory }) => normalizeDistrictName(territory.name)));
  }
  return null;
}

function scopedMoolaAgents(agents, districtScope) {
  return districtScope === null ? agents : agents.filter((agent) => districtScope.has(normalizeDistrictName(agent.district)));
}

const agentCodeKey = (value) => String(value || '').trim().toLocaleUpperCase();

async function enrichIremboTerritories(agents) {
  const codes = [...new Set(agents.map((agent) => String(agent.agentId || '').trim()).filter(Boolean))];
  const phoneSuffixes = [...new Set(agents.map((agent) => normalizePhoneField(agent.phoneNumber))
    .filter(Boolean).map((phone) => phone.replace(/\D/g, '').slice(-9)).filter((phone) => phone.length === 9))];
  if (!codes.length && !phoneSuffixes.length) return agents;
  const localRowsById = new Map();
  const localSelect = {
    id: true, agentId: true, name: true, phoneNumber: true, territoryId: true, isOnHold: true,
    venue: true, address: true, registeredLatitude: true, registeredLongitude: true,
    gpsAccuracy: true, locationVerified: true,
    territory: { select: { name: true, parent: { select: { name: true } } } },
    sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } },
  };
  for (let start = 0; start < codes.length; start += 500) {
    const rows = await prisma.agent.findMany({
      // Match the external Irembo roster case-insensitively so saved venue and
      // movement state still joins to its local agent record when casing differs.
      where: { agentId: { in: codes.slice(start, start + 500), mode: 'insensitive' }, isDemo: false },
      select: localSelect,
    });
    for (const row of rows) localRowsById.set(row.id, row);
  }
  for (let start = 0; start < phoneSuffixes.length; start += 100) {
    const rows = await prisma.agent.findMany({
      where: { isDemo: false, OR: phoneSuffixes.slice(start, start + 100).map((suffix) => ({ phoneNumber: { endsWith: suffix } })) },
      select: localSelect,
    });
    for (const row of rows) localRowsById.set(row.id, row);
  }
  const localRows = [...localRowsById.values()];
  const preferredCodeByKey = new Map(codes.map((code) => [agentCodeKey(code), code]));
  const byCode = new Map();
  const scoreByCode = new Map();
  for (const row of localRows) {
    const key = agentCodeKey(row.agentId);
    const score = Number(String(row.agentId || '').trim() === preferredCodeByKey.get(key)) * 4
      + Number(!row.isOnHold) * 2
      + Number(hasAssignedVenue(row));
    if (score > (scoreByCode.get(key) ?? -1)) {
      byCode.set(key, row);
      scoreByCode.set(key, score);
    }
  }
  const localRowsByPhone = new Map();
  for (const local of localRows) {
    const phone = normalizePhoneField(local.phoneNumber);
    if (!phone) continue;
    const matches = localRowsByPhone.get(phone) || [];
    matches.push(local);
    localRowsByPhone.set(phone, matches);
  }
  const normalizeAgentName = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .trim().toLocaleLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
  return agents.map((agent) => {
    const codeMatch = byCode.get(agentCodeKey(agent.agentId));
    const phoneMatches = localRowsByPhone.get(normalizePhoneField(agent.phoneNumber)) || [];
    const sameNameMatches = phoneMatches.filter((candidate) => normalizeAgentName(candidate.name) === normalizeAgentName(agent.name));
    const local = codeMatch || (sameNameMatches.length === 1 ? sameNameMatches[0] : null);
    if (!local) return agent;
    return {
      ...agent,
      localAgentId: local.id,
      localTerritoryId: local.territoryId,
      venue: local.venue || '',
      fieldLocation: {
        territoryId: local.territoryId,
        province: local.territory?.parent?.name || '',
        district: local.territory?.name || '',
        sector: local.sector?.name || '',
        cell: local.cell?.name || '',
        village: local.village?.name || '',
        venue: local.venue || '',
        address: local.address || '',
        latitude: local.registeredLatitude,
        longitude: local.registeredLongitude,
        accuracy: local.gpsAccuracy,
        locationVerified: local.locationVerified,
      },
      registryDistrict: agent.district || '',
      isOnHold: local.isOnHold,
      province: local.territory?.parent?.name || agent.province || '',
      district: local.territory?.name || agent.district || '',
      sector: agent.sector || local.sector?.name || '',
      cell: agent.cell || local.cell?.name || '',
      village: agent.village || local.village?.name || '',
    };
  });
}

async function withMoolaFieldLocations(agents, districtScope, hideOnHold = false) {
  const ids = agents.map(({ id }) => id).filter(Boolean);
  if (!ids.length) return [];
  const [locations, transfers] = await Promise.all([
    prisma.moolaAgentLocation.findMany({
      where: { externalAgentId: { in: ids } },
      include: {
        territory: { select: { id: true, name: true } },
        relocationRequests: { where: { status: 'PENDING' }, take: 1, include: { toTerritory: { select: { id: true, name: true } } } },
      },
    }),
    prisma.moolaAgentTransfer.findMany({ where: { externalAgentId: { in: ids }, status: { in: ['PENDING', 'ON_HOLD'] } }, include: { fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } }, requestedByTc: { select: { id: true, firstName: true, lastName: true } }, recipientTc: { select: { id: true, firstName: true, lastName: true } } }, orderBy: { requestedAt: 'desc' } }),
  ]);
  const byId = new Map(locations.map((location) => [location.externalAgentId, location]));
  const transferById = new Map();
  for (const transfer of transfers) if (!transferById.has(transfer.externalAgentId)) transferById.set(transfer.externalAgentId, transfer);
  return agents.map((agent) => {
    const location = byId.get(agent.id);
    const pendingTransfer = transferById.get(agent.id) || null;
    if (!location) return { ...agent, cell: agent.cell || '', village: agent.village || '', pendingTransfer };
    const district = location.territory?.name || agent.district;
    return {
      ...agent,
      registryDistrict: agent.district,
      district,
      cell: location.cellName || agent.cell || '',
      village: location.villageName || agent.village || '',
      fieldLocation: {
        territoryId: location.territoryId,
        sectorId: location.sectorId,
        cellId: location.cellId,
        villageId: location.villageId,
        district,
        sector: location.sectorName || agent.sector,
        cell: location.cellName || '',
        village: location.villageName || '',
        venue: location.venue || '',
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
        locationVerified: location.locationVerified,
        isOnHold: location.isOnHold,
        firstLocationCapturedAt: location.firstLocationCapturedAt,
        firstVisitCompletedAt: location.firstVisitCompletedAt,
        pendingRelocation: location.relocationRequests[0] || null,
      },
      pendingTransfer,
    };
  }).filter((agent) => (districtScope === null || districtScope.has(normalizeDistrictName(agent.district)))
    && !(hideOnHold && (agent.fieldLocation?.isOnHold || agent.pendingTransfer?.status === 'ON_HOLD')));
}

function getMoolaAnalytics(agents, fetchedAt, stale, canSeeMoney, balanceRows = []) {
  const byStatus = Object.fromEntries(ACTIVITY_LEVELS.map(({ name }) => [name, 0]));
  const districts = new Map();
  const categories = new Map();
  const registrationMonths = new Map();
  let reportedDepositCount = 0;
  let depositors = 0;
  let totalDeposited = 0;
  for (const agent of agents) {
    byStatus[agent.activityStatus] = (byStatus[agent.activityStatus] || 0) + 1;
    reportedDepositCount += agent.reportedDepositCount;
    if (agent.hasDeposited) depositors += 1;
    totalDeposited += agent.totalDeposited;
    const districtName = agent.district || 'Unknown';
    const district = districts.get(districtName) || { name: districtName, total: 0 };
    district.total += 1;
    district[agent.activityStatus] = (district[agent.activityStatus] || 0) + 1;
    districts.set(districtName, district);
    const categoryName = agent.agentCategory || agent.businessType || 'Unspecified';
    categories.set(categoryName, (categories.get(categoryName) || 0) + 1);
    if (agent.registrationDate) {
      const date = new Date(agent.registrationDate);
      if (!Number.isNaN(date.getTime())) {
        const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
        registrationMonths.set(key, (registrationMonths.get(key) || 0) + 1);
      }
    }
  }
  const now = new Date();
  const monthlyRegistrations = Array.from({ length: 12 }, (_, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 1));
    const key = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    return { month: key, count: registrationMonths.get(key) || 0 };
  });
  return {
    totalAgents: agents.length,
    byStatus,
    activityLevels: ACTIVITY_LEVELS,
    reportedDepositCount,
    depositingAgents: depositors,
    agentsWithoutDeposits: Math.max(0, agents.length - depositors),
    byDistrict: [...districts.values()].sort((a, b) => b.total - a.total).slice(0, 10),
    byCategory: [...categories.entries()].map(([name, total]) => ({ name, total })).sort((a, b) => b.total - a.total).slice(0, 8),
    registrationsByMonth: monthlyRegistrations,
    filters: getNetworkFilterOptions(agents),
    totalDeposited: canSeeMoney ? totalDeposited : null,
    floatBalance: canSeeMoney ? balanceRows.reduce((sum, row) => sum + numberOrZero(row.balance), 0) : null,
    fetchedAt,
    stale,
    source: 'DDIN agent registry',
    activityCountSource: 'countDeposit from manual deposit report',
  };
}

function shapeMoolaAgent(agent, canSeeMoney) {
  const { totalDeposited, depositActivity = [], datedDepositActivity: _datedDepositActivity, ...publicFields } = agent;
  const safeActivity = depositActivity.map(({ bankUsed, depositCount, totalDeposited: amount }) => ({ bankUsed, depositCount, totalDeposited: canSeeMoney ? amount : null }));
  publicFields.depositActivity = safeActivity;
  return canSeeMoney ? { ...publicFields, totalDeposited } : publicFields;
}

function isVenueAssignmentAudit(details) {
  const from = details?.from || {};
  const to = details?.to || {};
  const previousVenue = String(from.venue || '').trim();
  const assignedVenue = String(to.venue || '').trim();
  return hasAssignedVenue({ venue: assignedVenue }) && previousVenue !== assignedVenue;
}

function createMovementTrackerRow(agent, events, tcId, network) {
  const acceptedTransfer = agent.acceptedTransfer
    || (agent.pendingTransfer?.recipientTcId === tcId && agent.pendingTransfer?.acceptedAt ? agent.pendingTransfer : null);
  const effectiveEvents = acceptedTransfer
    ? [...events, { kind: 'TRANSFER', pending: true, requestedByTcId: tcId, requestedAt: acceptedTransfer.acceptedAt || acceptedTransfer.requestedAt }]
    : events;
  const { chronological, latestMovement, hasAssignedVenue, status } = movementStatusForAgent(agent, effectiveEvents);
  const successful = chronological.filter((event) => event.successful);
  const mine = successful.filter((event) => event.requestedByTcId === tcId);
  const latest = chronological.find((event) => event.requestedByTcId === tcId) || successful[0] || null;
  const district = agent.district || agent.territory || '';
  const displayName = agent.name || agent.agentName || agent.agentId || agent.id || 'Agent';
  return {
    id: String(agent.id || agent.agentId),
    code: String(agent.agentId || agent.loginName || agent.id || ''),
    name: displayName,
    phone: agent.phoneNumber || agent.phone || '',
    district,
    territoryId: agent.localTerritoryId || agent.territoryId || agent.fieldLocation?.territoryId || '',
    location: [agent.sector, agent.cell, agent.village].filter(Boolean).join(' · '),
    inAssignedRoster: agent.inAssignedRoster !== false,
    status,
    transferLocationPending: Boolean(acceptedTransfer && !hasAssignedVenue),
    transferId: acceptedTransfer?.id || '',
    localAgentId: agent.localAgentId || '',
    movedByMe: status === 'MOVED' && mine.length > 0,
    movementType: latest?.kind || (hasAssignedVenue ? 'RELOCATION' : null),
    movedAt: latest ? movementTimestamp(latest) : null,
    movedBy: latest?.requestedByName || '',
    profilePath: network === 'IREMBO'
      ? (agent.trackerFallback && agent.localAgentId
        ? `/agents/${encodeURIComponent(agent.localAgentId)}`
        : `/irembo/agents/${encodeURIComponent(agent.id || agent.agentId)}`)
      : `/moola-plus/agents/${encodeURIComponent(agent.id)}`,
  };
}

function movementTrackerResponse(rows, req, activitySummary = {}) {
  const rosterRows = rows.filter((row) => row.inAssignedRoster);
  const movedByMe = rows.filter((row) => row.inAssignedRoster && row.movedByMe);
  const distinctByType = (type) => new Set(movedByMe.filter((row) => row.movementType === type).map((row) => row.id)).size;
  const summary = {
    totalAgents: rosterRows.length,
    moved: rosterRows.filter((row) => row.status === 'MOVED').length,
    movedByMe: new Set(movedByMe.map((row) => row.id)).size,
    transfersByMe: activitySummary.transfersByMe ?? distinctByType('TRANSFER'),
    relocationsByMe: activitySummary.relocationsByMe ?? distinctByType('RELOCATION'),
    approvedRelocationsByMe: activitySummary.approvedRelocationsByMe ?? distinctByType('RELOCATION'),
    venueAssignmentsByMe: activitySummary.venueAssignmentsByMe ?? 0,
    pending: rosterRows.filter((row) => row.status === 'PENDING').length,
    notMoved: rosterRows.filter((row) => row.status === 'NOT_MOVED').length,
    transferLocationPending: rosterRows.filter((row) => row.transferLocationPending).length,
  };
  const search = String(req.query.search || '').trim().toLocaleLowerCase();
  const district = String(req.query.district || '').trim();
  const status = String(req.query.status || 'ALL').trim().toUpperCase();
  const kind = String(req.query.kind || 'ALL').trim().toUpperCase();
  const filtered = rows.filter((row) => {
    if (status === 'MOVED_BY_ME' && (!row.inAssignedRoster || row.status !== 'MOVED' || !row.movedByMe)) return false;
    if (status === 'ALL' && !row.inAssignedRoster) return false;
    if (status === 'PENDING' && row.status !== 'PENDING') return false;
    if (status === 'NOT_MOVED' && (!row.inAssignedRoster || row.status !== 'NOT_MOVED')) return false;
    if (status === 'MOVED' && (!row.inAssignedRoster || row.status !== 'MOVED')) return false;
    if (status === 'LOCATION_PENDING' && !row.transferLocationPending) return false;
    if (kind !== 'ALL' && row.movementType !== kind) return false;
    if (district && normalizeDistrictName(row.district) !== normalizeDistrictName(district)) return false;
    if (search && ![row.name, row.code, row.phone, row.district, row.location].some((value) => String(value || '').toLocaleLowerCase().includes(search))) return false;
    return true;
  }).sort((a, b) => a.name.localeCompare(b.name));
  const limit = 25;
  const pages = Math.ceil(filtered.length / limit);
  const requestedPage = Number.parseInt(req.query.page, 10);
  const page = Math.min(Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1, Math.max(pages, 1));
  return {
    data: filtered.slice((page - 1) * limit, page * limit),
    total: filtered.length,
    page,
    pages,
    limit,
    summary,
    filters: { districts: [...new Set(rows.map((row) => row.district).filter(Boolean))].sort((a, b) => a.localeCompare(b)) },
  };
}

router.get('/agent-movement-tracker', authenticateToken, requireRole('TC'), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const network = String(req.query.network || 'IREMBO').toUpperCase();
    if (!['IREMBO', 'MOOLA_PLUS'].includes(network)) return res.status(400).json({ error: 'Choose Irembo or Moola Plus.' });
    const districts = await allowedNetworkDistricts(req.user);
    const rows = [];
    let activitySummary = {};

    if (network === 'IREMBO') {
      const [feed, activeAssignments, venueAudits] = await Promise.all([
        fetchIremboActivityData(),
        prisma.tcTerritoryAssignment.findMany({ where: { tcId: req.user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } }, select: { territoryId: true, territory: { select: { name: true } } } }),
        prisma.auditLog.findMany({
          where: { userId: req.user.id, action: 'SAVE_TC_AGENT_LOCATION_DETAILS', resourceType: 'Agent' },
          select: { id: true, userId: true, resourceId: true, createdAt: true, details: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      ]);
      const venueAssignmentAudits = venueAudits.filter((entry) => isVenueAssignmentAudit(entry.details));
      const roster = scopedMoolaAgents((await enrichIremboTerritories(feed.agents)).filter((agent) => !agent.isOnHold), districts);
      const assignedDistrictIds = activeAssignments.map(({ territoryId }) => territoryId);
      const acceptedTransfers = assignedDistrictIds.length ? await prisma.agentTransfer.findMany({
        where: { recipientTcId: req.user.id, status: { in: ['PENDING', 'COMPLETED'] }, acceptedAt: { not: null }, toTerritoryId: { in: assignedDistrictIds } },
        select: {
          id: true, agentId: true, requestedAt: true, acceptedAt: true,
          status: true,
          agent: { select: { id: true, agentId: true, name: true, phoneNumber: true, venue: true, territoryId: true, isOnHold: true, status: true, territory: { select: { name: true } }, sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } } } },
        },
        orderBy: [{ acceptedAt: 'desc' }, { requestedAt: 'desc' }],
      }) : [];
      const transferRows = await prisma.agentTransfer.findMany({
        where: { requestedByTcId: req.user.id, status: { in: ['PENDING', 'ON_HOLD', 'COMPLETED'] } },
        select: { agentId: true, requestedByTcId: true, requestedAt: true, completedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } }, agent: { select: { id: true, agentId: true, name: true, phoneNumber: true, territory: { select: { name: true } }, sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } } } } },
      });
      const relocationRows = await prisma.agentRelocationRequest.findMany({
        where: { requestedByTcId: req.user.id, status: { in: ['PENDING', 'APPROVED'] } },
        select: { agentId: true, requestedByTcId: true, requestedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } }, agent: { select: { id: true, agentId: true, name: true, phoneNumber: true, territory: { select: { name: true } }, sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } } } } },
      });
      const approvedRelocationAgentIds = new Set(relocationRows.filter((event) => event.status === 'APPROVED').map((event) => event.agentId));
      const venueAssignmentAgentIds = new Set(venueAssignmentAudits.map((event) => event.resourceId).filter(Boolean));
      activitySummary = {
        transfersByMe: new Set(transferRows.filter((event) => event.status === 'COMPLETED').map((event) => event.agentId)).size,
        approvedRelocationsByMe: approvedRelocationAgentIds.size,
        venueAssignmentsByMe: venueAssignmentAgentIds.size,
        relocationsByMe: new Set([...approvedRelocationAgentIds, ...venueAssignmentAgentIds]).size,
      };
      const candidates = new Map(roster.map((agent) => [agentCodeKey(agent.agentId || agent.id), { ...agent, trackerKey: agentCodeKey(agent.agentId || agent.id), inAssignedRoster: true }]));
      const auditLocalIds = [...new Set(venueAssignmentAudits.map((entry) => entry.resourceId).filter(Boolean))];
      const auditedAgents = auditLocalIds.length ? await prisma.agent.findMany({
        where: { id: { in: auditLocalIds } },
        select: {
          id: true, agentId: true, name: true, phoneNumber: true,
          territory: { select: { name: true } }, sector: { select: { name: true } },
          cell: { select: { name: true } }, village: { select: { name: true } },
        },
      }) : [];
      for (const agent of auditedAgents) {
        const key = agentCodeKey(agent.agentId);
        if (!key) continue;
        const existing = candidates.get(key);
        if (existing) {
          candidates.set(key, { ...existing, localAgentId: agent.id });
          continue;
        }
        candidates.set(key, {
          id: agent.agentId, agentId: agent.agentId, name: agent.name, phoneNumber: agent.phoneNumber || '',
          district: agent.territory?.name || '', sector: agent.sector?.name || '', cell: agent.cell?.name || '', village: agent.village?.name || '',
          localAgentId: agent.id, trackerKey: key, trackerFallback: true, inAssignedRoster: false,
        });
      }
      for (const event of [...transferRows, ...relocationRows]) {
        const agent = event.agent;
        const candidateKey = agentCodeKey(agent?.agentId);
        if (!candidateKey || candidates.has(candidateKey)) continue;
        const assignedSource = activeAssignments.some(({ territory }) => normalizeDistrictName(territory.name) === normalizeDistrictName(event.fromTerritory?.name));
        if (assignedSource) candidates.set(candidateKey, {
          id: agent.agentId, agentId: agent.agentId, name: agent.name, phoneNumber: agent.phoneNumber,
          district: agent.territory?.name || event.toTerritory?.name || '', sector: agent.sector?.name || '', cell: agent.cell?.name || '', village: agent.village?.name || '',
          localAgentId: agent.id, trackerKey: candidateKey, trackerFallback: true, inAssignedRoster: false,
        });
      }
      for (const transfer of acceptedTransfers) {
        const agent = transfer.agent;
        if (!agent || agent.isOnHold || agent.status !== 'ACTIVE' || !assignedDistrictIds.includes(agent.territoryId)) continue;
        const key = agentCodeKey(agent?.agentId);
        if (!key) continue;
        const current = candidates.get(key);
        const currentVenue = hasAssignedVenue(current) ? current.venue : hasAssignedVenue(agent) ? agent.venue : '';
        const acceptedTransfer = { id: transfer.id, requestedAt: transfer.requestedAt, acceptedAt: transfer.acceptedAt, recipientTcId: req.user.id, status: transfer.status };
        if (current) {
          candidates.set(key, { ...current, localAgentId: agent.id, localTerritoryId: agent.territoryId, acceptedTransfer, venue: currentVenue });
        } else {
          candidates.set(key, {
          id: agent.agentId, agentId: agent.agentId, name: agent.name, phoneNumber: agent.phoneNumber || '',
          district: agent.territory?.name || '', sector: agent.sector?.name || '', cell: agent.cell?.name || '', village: agent.village?.name || '', venue: currentVenue,
          localAgentId: agent.id, localTerritoryId: agent.territoryId, trackerKey: key,
            trackerFallback: true, inAssignedRoster: true, acceptedTransfer,
          });
        }
      }
      const localIds = [...new Set([...candidates.values()].map((agent) => agent.localAgentId).filter(Boolean))];
      const [completedTransfers, approvedRelocations, allVenueAudits, adminMovementAudits] = localIds.length ? await Promise.all([
        prisma.agentTransfer.findMany({ where: { agentId: { in: localIds }, status: 'COMPLETED' }, select: { agentId: true, requestedByTcId: true, requestedAt: true, completedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } } }),
        prisma.agentRelocationRequest.findMany({ where: { agentId: { in: localIds }, status: 'APPROVED' }, select: { agentId: true, requestedByTcId: true, requestedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } } }),
        prisma.auditLog.findMany({ where: { resourceId: { in: localIds }, resourceType: 'Agent', action: 'SAVE_TC_AGENT_LOCATION_DETAILS' }, select: { userId: true, resourceId: true, createdAt: true, details: true, user: { select: { firstName: true, lastName: true } } } }),
        prisma.auditLog.findMany({ where: { resourceId: { in: localIds }, resourceType: 'Agent', action: 'ADMIN_RELOCATE_AGENT' }, select: { resourceId: true, createdAt: true, details: true, user: { select: { firstName: true, lastName: true } } } }),
      ]) : [[], [], [], []];
      for (const agent of candidates.values()) {
        const localId = agent.localAgentId;
        const events = [
          ...completedTransfers.filter((event) => event.agentId === localId).map((event) => ({ ...event, kind: 'TRANSFER', successful: true, pending: false, requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...approvedRelocations.filter((event) => event.agentId === localId).map((event) => ({ ...event, kind: 'RELOCATION', successful: true, pending: false, requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...transferRows.filter((event) => event.agentId === localId).map((event) => ({ ...event, kind: 'TRANSFER', successful: event.status === 'COMPLETED', pending: ['PENDING', 'ON_HOLD'].includes(event.status), requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...relocationRows.filter((event) => event.agentId === localId).map((event) => ({ ...event, kind: 'RELOCATION', successful: event.status === 'APPROVED', pending: event.status === 'PENDING', requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...allVenueAudits.filter((entry) => entry.resourceId === localId && isVenueAssignmentAudit(entry.details)).map((entry) => ({
            kind: 'RELOCATION', successful: true, pending: false, requestedByTcId: entry.userId,
            requestedAt: entry.createdAt, completedAt: entry.createdAt,
            requestedByName: [entry.user.firstName, entry.user.lastName].filter(Boolean).join(' '),
          })),
          ...adminMovementAudits.filter((entry) => entry.resourceId === localId).map((entry) => ({
            kind: 'RELOCATION', successful: true, pending: false,
            requestedAt: entry.createdAt, completedAt: entry.createdAt,
            requestedByName: [entry.user.firstName, entry.user.lastName].filter(Boolean).join(' '),
          })),
        ];
        rows.push(createMovementTrackerRow(agent, events, req.user.id, network));
      }
      void feed;
    } else {
      const [registry, activeAssignments, venueAudits] = await Promise.all([
        fetchDdinAgentData(),
        prisma.tcTerritoryAssignment.findMany({ where: { tcId: req.user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } }, select: { territory: { select: { name: true } } } }),
        prisma.auditLog.findMany({
          where: { userId: req.user.id, action: 'SAVE_TC_MOOLA_LOCATION_DETAILS', resourceType: 'MoolaAgentLocation' },
          select: { id: true, userId: true, resourceId: true, createdAt: true, details: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        }),
      ]);
      const venueAssignmentAudits = venueAudits.filter((entry) => isVenueAssignmentAudit(entry.details));
      const acceptedTransfers = await prisma.moolaAgentTransfer.findMany({
        where: { recipientTcId: req.user.id, toTerritoryId: { in: req.user.assignedTerritories || [] }, status: { in: ['PENDING', 'COMPLETED'] }, acceptedAt: { not: null } },
        select: { id: true, externalAgentId: true, agentName: true, loginName: true, phoneNumber: true, requestedAt: true, acceptedAt: true, status: true, toTerritory: { select: { id: true, name: true } } },
        orderBy: [{ acceptedAt: 'desc' }, { requestedAt: 'desc' }],
      });
      const acceptedLocations = acceptedTransfers.length ? await prisma.moolaAgentLocation.findMany({
        where: { externalAgentId: { in: acceptedTransfers.map(({ externalAgentId }) => externalAgentId) } },
        select: { externalAgentId: true, territoryId: true, venue: true, isOnHold: true, territory: { select: { name: true } }, sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } } },
      }) : [];
      const acceptedLocationById = new Map(acceptedLocations.map((location) => [location.externalAgentId, location]));
      const roster = await withMoolaFieldLocations(registry.agents, districts, true);
      const transferRows = await prisma.moolaAgentTransfer.findMany({
        where: { requestedByTcId: req.user.id, status: { in: ['PENDING', 'ON_HOLD', 'COMPLETED'] } },
        select: { externalAgentId: true, agentName: true, loginName: true, phoneNumber: true, requestedByTcId: true, requestedAt: true, completedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } },
      });
      const relocationRows = await prisma.moolaRelocationRequest.findMany({
        where: { requestedByTcId: req.user.id, status: { in: ['PENDING', 'APPROVED'] } },
        select: { externalAgentId: true, agentName: true, loginName: true, requestedByTcId: true, requestedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } },
      });
      const approvedRelocationAgentIds = new Set(relocationRows.filter((event) => event.status === 'APPROVED').map((event) => String(event.externalAgentId)));
      const venueAssignmentAgentIds = new Set(venueAssignmentAudits.map((event) => String(event.resourceId)).filter(Boolean));
      activitySummary = {
        transfersByMe: new Set(transferRows.filter((event) => event.status === 'COMPLETED').map((event) => String(event.externalAgentId))).size,
        approvedRelocationsByMe: approvedRelocationAgentIds.size,
        venueAssignmentsByMe: venueAssignmentAgentIds.size,
        relocationsByMe: new Set([...approvedRelocationAgentIds, ...venueAssignmentAgentIds]).size,
      };
      const candidates = new Map(roster.map((agent) => [String(agent.id || '').trim(), { ...agent, trackerKey: String(agent.id || '').trim(), inAssignedRoster: true }]));
      const missingAuditIds = venueAssignmentAudits.map((entry) => String(entry.resourceId || '')).filter((id) => id && !candidates.has(id));
      const auditedLocations = missingAuditIds.length ? await prisma.moolaAgentLocation.findMany({
        where: { externalAgentId: { in: [...new Set(missingAuditIds)] } },
        select: { externalAgentId: true, agentName: true, loginName: true, territory: { select: { name: true } }, sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } } },
      }) : [];
      for (const location of auditedLocations) {
        const id = String(location.externalAgentId || '').trim();
        if (candidates.has(id)) continue;
        candidates.set(id, {
          id, agentId: id, name: location.agentName, loginName: location.loginName,
          phone: '', district: location.territory?.name || '', sector: location.sector?.name || '',
          cell: location.cell?.name || '', village: location.village?.name || '',
          trackerKey: id, inAssignedRoster: false,
        });
      }
      for (const event of [...transferRows, ...relocationRows]) {
        const candidateKey = String(event.externalAgentId || '').trim();
        if (candidates.has(candidateKey)) continue;
        const assignedSource = activeAssignments.some(({ territory }) => normalizeDistrictName(territory.name) === normalizeDistrictName(event.fromTerritory?.name));
        if (assignedSource) candidates.set(candidateKey, {
          id: candidateKey, name: event.agentName, loginName: event.loginName, phone: event.phoneNumber || '',
          district: event.toTerritory?.name || event.fromTerritory?.name || '', sector: '', cell: '', village: '', trackerKey: candidateKey, inAssignedRoster: false,
        });
      }
      for (const transfer of acceptedTransfers) {
        const id = String(transfer.externalAgentId || '').trim();
        if (!id) continue;
        const existing = candidates.get(id);
        const location = acceptedLocationById.get(id);
        const currentTerritoryId = location?.territoryId || transfer.toTerritory?.id || '';
        if (!(req.user.assignedTerritories || []).includes(currentTerritoryId) || location?.isOnHold) continue;
        const acceptedTransfer = { id: transfer.id, requestedAt: transfer.requestedAt, acceptedAt: transfer.acceptedAt, recipientTcId: req.user.id, status: transfer.status };
        if (existing) candidates.set(id, {
          ...existing, acceptedTransfer, pendingTransfer: acceptedTransfer,
          territoryId: location?.territoryId || existing.territoryId || transfer.toTerritory?.id || '',
          district: location?.territory?.name || existing.district || transfer.toTerritory?.name || '',
          venue: location?.venue || existing.venue || '',
          sector: location?.sector?.name || existing.sector || '', cell: location?.cell?.name || existing.cell || '', village: location?.village?.name || existing.village || '',
          fieldLocation: location ? { ...(existing.fieldLocation || {}), territoryId: location.territoryId, venue: location.venue, district: location.territory?.name, sector: location.sector?.name, cell: location.cell?.name, village: location.village?.name } : existing.fieldLocation,
        });
        else candidates.set(id, {
          id, agentId: id, name: transfer.agentName, loginName: transfer.loginName, territoryId: transfer.toTerritory?.id || '',
          phone: transfer.phoneNumber || '', district: location?.territory?.name || transfer.toTerritory?.name || '', sector: location?.sector?.name || '', cell: location?.cell?.name || '', village: location?.village?.name || '', venue: location?.venue || '',
          ...(location ? { territoryId: location.territoryId, fieldLocation: { territoryId: location.territoryId, venue: location.venue, district: location.territory?.name, sector: location.sector?.name, cell: location.cell?.name, village: location.village?.name } } : {}),
          trackerKey: id, inAssignedRoster: true, acceptedTransfer,
        });
      }
      const externalIds = [...candidates.keys()];
      const [completedTransfers, approvedRelocations, allVenueAudits, adminMovementAudits] = externalIds.length ? await Promise.all([
        prisma.moolaAgentTransfer.findMany({ where: { externalAgentId: { in: externalIds }, status: 'COMPLETED' }, select: { externalAgentId: true, requestedByTcId: true, requestedAt: true, completedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } } }),
        prisma.moolaRelocationRequest.findMany({ where: { externalAgentId: { in: externalIds }, status: 'APPROVED' }, select: { externalAgentId: true, requestedByTcId: true, requestedAt: true, reviewedAt: true, status: true, fromTerritory: { select: { name: true } }, toTerritory: { select: { name: true } }, requestedByTc: { select: { firstName: true, lastName: true } } } }),
        prisma.auditLog.findMany({ where: { resourceId: { in: externalIds }, resourceType: 'MoolaAgentLocation', action: 'SAVE_TC_MOOLA_LOCATION_DETAILS' }, select: { userId: true, resourceId: true, createdAt: true, details: true, user: { select: { firstName: true, lastName: true } } } }),
        prisma.auditLog.findMany({ where: { resourceId: { in: externalIds }, resourceType: 'MoolaAgentLocation', action: 'ADMIN_RELOCATE_MOOLA_AGENT' }, select: { resourceId: true, createdAt: true, details: true, user: { select: { firstName: true, lastName: true } } } }),
      ]) : [[], [], [], []];
      for (const agent of candidates.values()) {
        const id = String(agent.id || '').trim();
        const events = [
          ...completedTransfers.filter((event) => event.externalAgentId === id).map((event) => ({ ...event, kind: 'TRANSFER', successful: true, pending: false, requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...approvedRelocations.filter((event) => event.externalAgentId === id).map((event) => ({ ...event, kind: 'RELOCATION', successful: true, pending: false, requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...transferRows.filter((event) => String(event.externalAgentId) === id).map((event) => ({ ...event, kind: 'TRANSFER', successful: event.status === 'COMPLETED', pending: ['PENDING', 'ON_HOLD'].includes(event.status), requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...relocationRows.filter((event) => String(event.externalAgentId) === id).map((event) => ({ ...event, kind: 'RELOCATION', successful: event.status === 'APPROVED', pending: event.status === 'PENDING', requestedByName: [event.requestedByTc?.firstName, event.requestedByTc?.lastName].filter(Boolean).join(' ') })),
          ...allVenueAudits.filter((entry) => String(entry.resourceId || '').trim() === id && isVenueAssignmentAudit(entry.details)).map((entry) => ({
            kind: 'RELOCATION', successful: true, pending: false, requestedByTcId: entry.userId,
            requestedAt: entry.createdAt, completedAt: entry.createdAt,
            requestedByName: [entry.user.firstName, entry.user.lastName].filter(Boolean).join(' '),
          })),
          ...adminMovementAudits.filter((entry) => String(entry.resourceId || '').trim() === id).map((entry) => ({
            kind: 'RELOCATION', successful: true, pending: false,
            requestedAt: entry.createdAt, completedAt: entry.createdAt,
            requestedByName: [entry.user.firstName, entry.user.lastName].filter(Boolean).join(' '),
          })),
        ];
        rows.push(createMovementTrackerRow(agent, events, req.user.id, network));
      }
      void registry;
    }
    res.json(movementTrackerResponse(rows, req, activitySummary));
  } catch (error) {
    console.error('TC agent movement tracker error:', error.code || error.name || 'Error');
    res.status(502).json({ error: 'Could not load your transfer and relocation activity.' });
  }
});

router.get('/moola-plus/movements', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const todayKey = kigaliDateKey(new Date());
    const selected = selectedDateWindow(String(req.query.fromDate || ''), String(req.query.toDate || ''), todayKey);
    if (selected.error) return res.status(400).json({ error: selected.error });
    const requestedAt = { gte: selected.range.gte, lt: selected.range.lt };
    const [transfers, relocations, transferStatusCounts, acceptedTransfers, relocationStatusCounts, adminMoves, venueAudits, relocationAudits] = await Promise.all([
      prisma.moolaAgentTransfer.findMany({ where: { requestedAt }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }], take: 500, include: {
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } }, recipientTc: { select: { firstName: true, lastName: true, username: true } },
      } }),
      prisma.moolaRelocationRequest.findMany({ where: { requestedAt }, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }], take: 500, include: {
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } }, reviewedBy: { select: { firstName: true, lastName: true, username: true } },
      } }),
      prisma.moolaAgentTransfer.groupBy({ by: ['status'], where: { requestedAt }, _count: { _all: true } }),
      prisma.moolaAgentTransfer.count({ where: { requestedAt, status: 'PENDING', acceptedAt: { not: null } } }),
      prisma.moolaRelocationRequest.groupBy({ by: ['status'], where: { requestedAt }, _count: { _all: true } }),
      prisma.auditLog.findMany({ where: { action: 'ADMIN_RELOCATE_MOOLA_AGENT', resourceType: 'MoolaAgentLocation', createdAt: requestedAt }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 500, include: { user: { select: { firstName: true, lastName: true, username: true } } } }),
      prisma.auditLog.findMany({ where: { action: 'SAVE_TC_MOOLA_LOCATION_DETAILS', resourceType: 'MoolaAgentLocation', createdAt: requestedAt }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1000, include: { user: { select: { firstName: true, lastName: true, username: true } } } }),
      prisma.auditLog.findMany({ where: { action: 'REQUEST_MOOLA_LOCATION_CHANGE', resourceType: 'MoolaRelocationRequest', createdAt: requestedAt }, select: { resourceId: true, details: true } }),
    ]);
    const transferCounts = Object.fromEntries(transferStatusCounts.map((row) => [row.status, row._count._all]));
    const relocationCounts = Object.fromEntries(relocationStatusCounts.map((row) => [row.status, row._count._all]));
    const relocationAuditById = new Map(relocationAudits.map(({ resourceId, details }) => [resourceId, details]));
    const locationVenueAudits = venueAudits.filter(({ details }) => isVenueAssignmentAudit(details));
    const venueOnlyRelocationCount = relocations.filter((item) => {
      const details = relocationAuditById.get(item.id) || {};
      const from = details.from || {};
      const to = details.to || {};
      return Boolean(from.villageId && from.villageId === to.villageId && from.sectorId === to.sectorId && from.cellId === to.cellId
        && String(from.venue || '').trim() !== String(to.venue || '').trim());
    }).length;
    const territoryIds = [...new Set([
      ...transfers.flatMap(({ fromTerritoryId, toTerritoryId }) => [fromTerritoryId, toTerritoryId]),
      ...relocations.flatMap(({ fromTerritoryId, toTerritoryId, toSectorId, toCellId, toVillageId }) => [fromTerritoryId, toTerritoryId, toSectorId, toCellId, toVillageId]),
      ...adminMoves.flatMap(({ details }) => [details?.fromTerritoryId, details?.toTerritoryId]),
      ...locationVenueAudits.flatMap(({ details }) => [details?.from?.territoryId, details?.from?.sectorId, details?.from?.cellId, details?.from?.villageId, details?.to?.territoryId, details?.to?.sectorId, details?.to?.cellId, details?.to?.villageId]),
      ...relocationAudits.flatMap(({ details }) => [details?.from?.territoryId, details?.from?.sectorId, details?.from?.cellId, details?.from?.villageId, details?.to?.territoryId, details?.to?.sectorId, details?.to?.cellId, details?.to?.villageId]),
    ].filter(Boolean))];
    const externalAgentIds = [...new Set([...adminMoves.map(({ resourceId }) => resourceId), ...locationVenueAudits.map(({ resourceId }) => resourceId)].filter(Boolean))];
    const [territories, agents] = await Promise.all([
      territoryIds.length ? prisma.territory.findMany({ where: { id: { in: territoryIds } }, select: { id: true, name: true } }) : [],
      externalAgentIds.length ? prisma.moolaAgentLocation.findMany({ where: { externalAgentId: { in: externalAgentIds } }, select: { externalAgentId: true, agentName: true, loginName: true } }) : [],
    ]);
    const territoryById = new Map(territories.map(({ id, name }) => [id, name]));
    const agentById = new Map(agents.map((agent) => [agent.externalAgentId, agent]));
    const personName = (person) => [person?.firstName, person?.lastName].filter(Boolean).join(' ') || person?.username || '—';
    const path = (location) => [location?.territoryId, location?.sectorId, location?.cellId, location?.villageId].map((id) => territoryById.get(id)).filter(Boolean);
    const rows = [
      ...transfers.map((item) => ({
        id: `moola-transfer-${item.id}`, kind: 'TRANSFER', network: 'MOOLA_PLUS', agentId: item.externalAgentId,
        agentName: item.agentName, agentNumber: item.loginName, phoneNumber: item.phoneNumber || '',
        from: item.fromTerritory?.name || 'Unrecorded district', to: item.toTerritory.name,
        requestedBy: personName(item.requestedByTc), reviewedBy: item.acceptedAt ? personName(item.recipientTc) : '—',
        status: item.status === 'COMPLETED' ? 'COMPLETED' : item.acceptedAt ? 'ACCEPTED_GPS_PENDING' : item.status,
        requestedAt: item.requestedAt, reviewedAt: item.acceptedAt || item.reviewedAt, completedAt: item.completedAt, reason: item.reason || '',
      })),
      ...relocations.map((item) => {
        const details = relocationAuditById.get(item.id) || {};
        const from = details.from || {};
        const to = details.to || {};
        const venueOnly = from.villageId && from.villageId === to.villageId && from.sectorId === to.sectorId && from.cellId === to.cellId
          && String(from.venue || '').trim() !== String(to.venue || '').trim();
        const toPath = [item.toTerritory.name, territoryById.get(item.toSectorId), territoryById.get(item.toCellId), territoryById.get(item.toVillageId), item.toVenue].filter(Boolean);
        return {
          id: `moola-relocation-${item.id}`, kind: 'RELOCATION', network: 'MOOLA_PLUS', agentId: item.externalAgentId,
          agentName: item.agentName, agentNumber: item.loginName, phoneNumber: '',
          from: [...(from.villageId ? path(from) : [item.fromTerritory.name]), ...(String(from.venue || '').trim() ? [String(from.venue).trim()] : [])].join(' · '),
          to: toPath.join(' · '), requestedBy: personName(item.requestedByTc), reviewedBy: item.reviewedBy ? personName(item.reviewedBy) : '—',
          status: item.status, requestedAt: item.requestedAt, reviewedAt: item.reviewedAt, completedAt: item.reviewedAt,
          reason: item.reason || '', destinationVenue: item.toVenue || '', fromVenue: String(from.venue || '').trim(),
          changeType: venueOnly ? 'VENUE_ASSIGNMENT' : 'LOCATION_RELOCATION',
        };
      }),
      ...adminMoves.map((entry) => {
        const details = entry.details || {};
        const agent = agentById.get(entry.resourceId) || {};
        const actor = personName(entry.user);
        return {
          id: `moola-admin-${entry.id}`, kind: 'ADMIN_RELOCATION', network: 'MOOLA_PLUS', agentId: entry.resourceId,
          agentName: details.agentName || agent.agentName || 'Moola Plus agent', agentNumber: agent.loginName || entry.resourceId, phoneNumber: '',
          from: territoryById.get(details.fromTerritoryId) || '—', to: territoryById.get(details.toTerritoryId) || '—',
          requestedBy: actor, reviewedBy: actor, status: 'COMPLETED', requestedAt: entry.createdAt, reviewedAt: entry.createdAt,
          completedAt: entry.createdAt, reason: details.reason || '',
        };
      }),
      ...locationVenueAudits.map((entry) => {
        const details = entry.details || {};
        const agent = agentById.get(entry.resourceId) || {};
        const actor = personName(entry.user);
        const from = details.from || {};
        const to = details.to || {};
        return {
          id: `moola-venue-${entry.id}`, kind: 'VENUE_ASSIGNMENT', network: 'MOOLA_PLUS', agentId: entry.resourceId,
          agentName: details.agentName || agent.agentName || 'Moola Plus agent', agentNumber: details.loginName || agent.loginName || entry.resourceId,
          phoneNumber: '', from: [...path({ ...from, territoryId: from.territoryId || to.territoryId }), ...(String(from.venue || '').trim() ? [String(from.venue).trim()] : [])].join(' · '),
          to: [...path(to), ...(String(to.venue || '').trim() ? [String(to.venue).trim()] : [])].join(' · '), destinationVenue: String(to.venue || '').trim(),
          fromVenue: String(from.venue || '').trim(), requestedBy: actor, reviewedBy: '—', status: 'COMPLETED', requestedAt: entry.createdAt,
          reviewedAt: null, completedAt: entry.createdAt, reason: 'Venue assigned within the agent’s existing village.', changeType: 'VENUE_ASSIGNMENT',
        };
      }),
    ].sort((a, b) => new Date(b.requestedAt) - new Date(a.requestedAt));
    const progressAssignments = await prisma.tcTerritoryAssignment.findMany({
      where: { isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } }, tc: { is: { role: 'TC', isActive: true } } },
      select: { tcId: true, territoryId: true, territory: { select: { name: true } }, tc: { select: { id: true, firstName: true, lastName: true, username: true } } },
    });
    const progressTcIds = [...new Set(progressAssignments.filter(({ tc }) => !isTransferRecipientExcluded(tc)).map(({ tcId }) => tcId))];
    const agentsByDistrict = new Map();
    const venueAgentsByDistrict = new Map();
    const addMoolaRosterAgent = (districtName, agentId, venue = '') => {
      const districtKey = normalizeDistrictName(districtName);
      const id = String(agentId || '').trim();
      if (!districtKey || !id) return;
      const ids = agentsByDistrict.get(districtKey) || new Set();
      ids.add(id);
      agentsByDistrict.set(districtKey, ids);
      if (hasAssignedVenue({ venue })) {
        const venueIds = venueAgentsByDistrict.get(districtKey) || new Set();
        venueIds.add(id);
        venueAgentsByDistrict.set(districtKey, venueIds);
      }
    };
    try {
      const moolaRegistry = await fetchDdinAgentData();
      const moolaRoster = await withMoolaFieldLocations(moolaRegistry.agents, null, true);
      for (const agent of moolaRoster) addMoolaRosterAgent(agent.district, agent.id, agent.fieldLocation?.venue);
    } catch {
      // The assigned local roster is the fallback when the external registry is unavailable.
      const progressTerritoryIds = [...new Set(progressAssignments.map(({ territoryId }) => territoryId))];
      if (progressTerritoryIds.length) {
        const localRoster = await prisma.moolaAgentLocation.findMany({
          where: { territoryId: { in: progressTerritoryIds }, isOnHold: false },
          select: { externalAgentId: true, venue: true, territory: { select: { name: true } } },
        });
        for (const agent of localRoster) addMoolaRosterAgent(agent.territory?.name, agent.externalAgentId, agent.venue);
      }
    }
    const [allTcTransfers, allTcIncomingTransfers, allTcRelocations] = progressTcIds.length ? await Promise.all([
      prisma.moolaAgentTransfer.findMany({
        where: { requestedByTcId: { in: progressTcIds }, status: { in: ['PENDING', 'ON_HOLD', 'COMPLETED'] } },
        select: { requestedByTcId: true, externalAgentId: true, fromTerritoryId: true, status: true },
      }),
      prisma.moolaAgentTransfer.findMany({
        where: { recipientTcId: { in: progressTcIds }, status: { in: ['PENDING', 'COMPLETED'] }, acceptedAt: { not: null } },
        select: { recipientTcId: true, externalAgentId: true, acceptedAt: true, requestedAt: true, status: true, toTerritoryId: true, toTerritory: { select: { name: true } } },
      }),
      prisma.moolaRelocationRequest.findMany({
        where: { requestedByTcId: { in: progressTcIds }, status: { in: ['PENDING', 'APPROVED'] } },
        select: { requestedByTcId: true, externalAgentId: true, fromTerritoryId: true, status: true },
      }),
    ]) : [[], [], []];
    const acceptedMoolaLocations = allTcIncomingTransfers.length ? await prisma.moolaAgentLocation.findMany({
      where: { externalAgentId: { in: [...new Set(allTcIncomingTransfers.map(({ externalAgentId }) => externalAgentId))] } },
      select: { externalAgentId: true, territoryId: true, venue: true, isOnHold: true, territory: { select: { name: true } } },
    }) : [];
    const acceptedMoolaLocationById = new Map(acceptedMoolaLocations.map((location) => [location.externalAgentId, location]));
    const currentAssignmentIds = new Set(progressAssignments.map(({ territoryId }) => territoryId));
    for (const transfer of allTcIncomingTransfers) {
      const location = acceptedMoolaLocationById.get(transfer.externalAgentId);
      const currentTerritoryId = location?.territoryId || transfer.toTerritoryId;
      if (!currentAssignmentIds.has(currentTerritoryId) || location?.isOnHold) continue;
      addMoolaRosterAgent(location?.territory?.name || transfer.toTerritory?.name, transfer.externalAgentId, location?.venue || '');
    }
    const progressByTc = [...new Map(progressAssignments.filter(({ tc }) => !isTransferRecipientExcluded(tc)).map((assignment) => [assignment.tcId, assignment.tc])).values()].map((tc) => {
      const assigned = progressAssignments.filter((assignment) => assignment.tcId === tc.id);
      const territoryIds = new Set(assigned.map(({ territoryId }) => territoryId));
      const territoryNames = new Set(assigned.map(({ territory }) => normalizeDistrictName(territory.name)));
      const denominator = new Set();
      for (const district of territoryNames) for (const id of agentsByDistrict.get(district) || []) denominator.add(id);
      const moved = new Set();
      for (const district of territoryNames) {
        for (const id of venueAgentsByDistrict.get(district) || []) if (denominator.has(id)) moved.add(id);
      }
      const pending = new Set();
      const markPending = (id) => { if (denominator.has(id) && !moved.has(id)) pending.add(id); };
      for (const transfer of allTcTransfers) {
        if (transfer.requestedByTcId === tc.id && territoryIds.has(transfer.fromTerritoryId) && ['PENDING', 'ON_HOLD'].includes(transfer.status)) markPending(transfer.externalAgentId);
      }
      for (const transfer of allTcIncomingTransfers) if (transfer.recipientTcId === tc.id) markPending(transfer.externalAgentId);
      for (const relocation of allTcRelocations) {
        if (relocation.requestedByTcId === tc.id && territoryIds.has(relocation.fromTerritoryId) && relocation.status === 'PENDING') markPending(relocation.externalAgentId);
      }
      const totalAgents = denominator.size;
      return {
        tcId: tc.id,
        name: [tc.firstName, tc.lastName].filter(Boolean).join(' ') || tc.username,
        assignedDistricts: territoryIds.size,
        movedAgents: moved.size,
        pendingAgents: pending.size,
        totalAgents,
        remainingAgents: Math.max(0, totalAgents - moved.size - pending.size),
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const transferTotal = Object.values(transferCounts).reduce((sum, value) => sum + value, 0);
    const relocationTotal = Object.values(relocationCounts).reduce((sum, value) => sum + value, 0);
    const reviewedRelocations = (relocationCounts.APPROVED || 0) + (relocationCounts.REJECTED || 0);
    res.json({
      selectedRange: { fromDate: selected.fromDate, toDate: selected.toDate },
      summary: {
        transferRequests: transferTotal, transfersCompleted: transferCounts.COMPLETED || 0,
        transfersAwaitingReview: Math.max(0, (transferCounts.PENDING || 0) - acceptedTransfers),
        relocations: relocationTotal, relocationsIncludingVenueAssignments: relocationTotal + locationVenueAudits.length,
        venueAssignments: locationVenueAudits.length + venueOnlyRelocationCount, relocationsApproved: relocationCounts.APPROVED || 0,
        relocationsRejected: relocationCounts.REJECTED || 0, relocationsAwaitingReview: relocationCounts.PENDING || 0,
        relocationApprovalRate: reviewedRelocations ? Number(((relocationCounts.APPROVED || 0) / reviewedRelocations * 100).toFixed(1)) : 0,
        adminRelocations: adminMoves.length,
      },
      progress: progressByTc,
      events: rows.slice(0, 1000), eventLimitReached: rows.length > 1000,
    });
  } catch (error) {
    console.error('Moola Plus movement report error:', error.code || error.name || 'Error');
    res.status(500).json({ error: 'Could not load Moola Plus transfer and relocation activity.' });
  }
});

router.get('/moola-plus/summary', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [registry, districts] = await Promise.all([fetchDdinAgentData(req.query.refresh === 'true'), allowedNetworkDistricts(req.user)]);
    const scoped = await withMoolaFieldLocations(registry.agents, districts, req.user.role === 'TC');
    const agents = filterNetworkAgents(scoped, req.query);
    const canSeeMoney = ['ADMIN', 'MANAGER'].includes(req.user.role);
    const summary = getMoolaAnalytics(agents, registry.fetchedAt, registry.stale, canSeeMoney, registry.balanceRows);
    summary.filters = getNetworkFilterOptions(scoped, await assignedTcFilterLocations(req.user));
    summary.performance = await getPerformanceSnapshot(agents.map((agent) => ({ ...agent, transactionCount: agent.reportedDepositCount })), req.user);
    res.json(summary);
  } catch (error) {
    console.error('DDIN agent registry summary error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load the DDIN Moola+ registry and activity reports.' });
  }
});

router.get('/moola-plus/agents', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [registry, districts] = await Promise.all([fetchDdinAgentData(), allowedNetworkDistricts(req.user)]);
    const canSeeMoney = ['ADMIN', 'MANAGER'].includes(req.user.role);
    const scoped = await withMoolaFieldLocations(registry.agents, districts, req.user.role === 'TC');
    const search = String(req.query.search || '').trim().toLocaleLowerCase();
    const status = String(req.query.status || '').trim().toLocaleLowerCase();
    const requestedAgentIds = new Set(String(req.query.agentIds || '').split(',').map((id) => id.trim()).filter(Boolean));
    const dateAndLocationFiltered = await filterMoolaAgentsByAreaIds(filterNetworkAgents(scoped, req.query), req.query);
    const filtered = dateAndLocationFiltered.filter((agent) => {
      if (requestedAgentIds.size && !requestedAgentIds.has(String(agent.id))) return false;
      if (status && agent.activityStatus.toLocaleLowerCase() !== status) return false;
      if (!search) return true;
      return [agent.id, agent.name, agent.loginName, agent.district, agent.sector, agent.businessType, agent.agentCategory]
        .some((value) => String(value || '').toLocaleLowerCase().includes(search));
    });
    const withFilters = sortNetworkAgents(filtered, req.query);
    if (String(req.query.download || '').toLowerCase() === 'location-roster') {
      return exportNetworkAgentLocationRosterCsv(res, withFilters, 'moola-plus');
    }
    if (String(req.query.download || '').toLowerCase() === 'csv') return exportNetworkAgentsCsv(res, withFilters, 'moola-plus');
    const summary = getMoolaAnalytics(dateAndLocationFiltered, registry.fetchedAt, registry.stale, canSeeMoney, registry.balanceRows);
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
    const pages = Math.ceil(withFilters.length / limit);
    const page = Math.min(Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1, Math.max(pages, 1));
    const pageAgents = withFilters.slice((page - 1) * limit, page * limit);
    const lastQualifiedVisitByAgent = await latestQualifiedVisits(prisma, 'MOOLA_PLUS', pageAgents.map(({ id }) => String(id)));
    res.json({
      data: pageAgents.map((agent) => ({
        ...shapeMoolaAgent(agent, canSeeMoney),
        ...coverageState(lastQualifiedVisitByAgent.get(String(agent.id))),
      })),
      total: withFilters.length,
      page,
      pages,
      summary,
      fetchedAt: registry.fetchedAt,
      stale: registry.stale,
      filters: {
        ...getNetworkFilterOptions(scoped, await assignedTcFilterLocations(req.user)),
      },
    });
  } catch (error) {
    console.error('DDIN agent registry list error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load Moola+ agents.' });
  }
});

// Small, money-free roster endpoint used by Phone Distribution. Moola Plus
// agents are upstream records, so this route is the source of truth for who
// can receive phone stock. Phone Champions are limited to their assigned
// sector and TCs to their assigned districts.
router.get('/moola-plus/phone-agents', authenticateToken, requireRole('ADMIN', 'TC', 'PHONE_CHAMPION'), async (req, res) => {
  try {
    const [registry, districts, assignment] = await Promise.all([
      fetchDdinAgentData(),
      req.user.role === 'PHONE_CHAMPION' ? Promise.resolve(null) : allowedNetworkDistricts(req.user),
      req.user.role === 'PHONE_CHAMPION'
        ? prisma.phoneChampionAssignment.findFirst({
          where: { championId: req.user.id, isActive: true },
          select: { territory: { select: { id: true, name: true, type: true, parent: { select: { id: true, name: true, type: true } } } } },
        })
        : Promise.resolve(null),
    ]);
    if (req.user.role === 'PHONE_CHAMPION' && !assignment) return res.status(403).json({ error: 'This Champion has no active phone distribution assignment.' });

    let agents = await withMoolaFieldLocations(registry.agents, districts, req.user.role === 'TC');
    if (assignment) {
      const assignedSector = normalizedFilter(assignment.territory?.name);
      const assignedDistrict = normalizedFilter(assignment.territory?.parent?.name);
      agents = agents.filter((agent) => normalizedFilter(agent.fieldLocation?.sector || agent.sector) === assignedSector
        && normalizedFilter(agent.fieldLocation?.district || agent.district) === assignedDistrict
        && !agent.fieldLocation?.isOnHold
        && agent.pendingTransfer?.status !== 'ON_HOLD');
    } else {
      agents = agents.filter((agent) => !agent.fieldLocation?.isOnHold && agent.pendingTransfer?.status !== 'ON_HOLD');
    }

    const search = String(req.query.search || '').trim().toLocaleLowerCase();
    const requestedAgentIds = new Set(String(req.query.agentIds || '').split(',').map((id) => id.trim()).filter(Boolean));
    if (requestedAgentIds.size) agents = agents.filter((agent) => requestedAgentIds.has(String(agent.id)));
    if (search) agents = agents.filter((agent) => [agent.id, agent.name, agent.loginName, agent.phone, agent.district, agent.sector]
      .some((value) => String(value || '').toLocaleLowerCase().includes(search)));

    const sort = String(req.query.sort || 'name').toLowerCase();
    if (sort === 'stock-asc' || sort === 'stock-desc') {
      const agentIds = agents.map((agent) => String(agent.id));
      const rows = agentIds.length ? await prisma.phone.groupBy({
        by: ['holderMoolaAgentId'],
        where: { holderMoolaAgentId: { in: agentIds }, status: 'ASSIGNED' },
        _count: { _all: true },
      }) : [];
      const stockByAgent = new Map(rows.map((row) => [row.holderMoolaAgentId, row._count._all]));
      agents.sort((left, right) => {
        const stockDifference = (stockByAgent.get(String(left.id)) || 0) - (stockByAgent.get(String(right.id)) || 0);
        return (sort === 'stock-desc' ? -stockDifference : stockDifference)
          || String(left.name || left.loginName).localeCompare(String(right.name || right.loginName));
      });
    } else {
      agents.sort((left, right) => String(left.name || left.loginName).localeCompare(String(right.name || right.loginName)));
    }
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
    const pages = Math.ceil(agents.length / limit);
    const page = Math.min(Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1, Math.max(pages, 1));
    const data = agents.slice((page - 1) * limit, page * limit).map((agent) => ({
      id: String(agent.id),
      name: String(agent.name || agent.loginName || 'Moola Plus agent'),
      loginName: String(agent.loginName || ''),
      phoneNumber: String(agent.phone || ''),
      province: String(agent.province || ''),
      district: String(agent.fieldLocation?.district || agent.district || ''),
      sector: String(agent.fieldLocation?.sector || agent.sector || ''),
      isOnHold: Boolean(agent.fieldLocation?.isOnHold || agent.pendingTransfer?.status === 'ON_HOLD'),
      activityStatus: String(agent.activityStatus || ''),
    }));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data, total: agents.length, page, limit, pages, fetchedAt: registry.fetchedAt, stale: registry.stale });
  } catch (error) {
    console.error('Moola Plus phone roster error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load eligible Moola Plus agents.' });
  }
});

router.get('/irembo/agents', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [feed, districts] = await Promise.all([fetchIremboActivityData(), allowedNetworkDistricts(req.user)]);
    const enriched = await enrichIremboTerritories(feed.agents);
    const scoped = scopedMoolaAgents(enriched.filter((agent) => req.user.role !== 'TC' || !agent.isOnHold), districts);
    const search = String(req.query.search || '').trim().toLocaleLowerCase();
    const filtered = sortNetworkAgents(filterNetworkAgents(scoped, req.query).filter((agent) => queryMatchesAgent(agent, req.query))
      .filter((agent) => !search || [agent.name, agent.agentId, agent.phoneNumber, agent.district, agent.sector, agent.cell, agent.village, agent.franchisee]
        .some((value) => String(value || '').toLocaleLowerCase().includes(search))), req.query);
    if (String(req.query.download || '').toLowerCase() === 'location-roster') {
      return exportNetworkAgentLocationRosterCsv(res, filtered, 'irembo');
    }
    if (String(req.query.download || '').toLowerCase() === 'csv') return exportNetworkAgentsCsv(res, filtered, 'irembo');
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
    const pages = Math.ceil(filtered.length / limit);
    const page = Math.min(Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1, Math.max(pages, 1));
    const pageAgents = filtered.slice((page - 1) * limit, page * limit);
    res.json({
      data: pageAgents, total: filtered.length, page, pages,
      filters: getNetworkFilterOptions(scoped, await assignedTcFilterLocations(req.user)), activityLevels: getIremboActivityLevels(), fetchedAt: feed.fetchedAt, stale: feed.stale,
    });
  } catch (error) {
    console.error('Irembo agent list error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load Irembo agents.' });
  }
});

router.get('/irembo/agents/:id', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [feed, districts] = await Promise.all([fetchIremboActivityData(), allowedNetworkDistricts(req.user)]);
    const agent = scopedMoolaAgents((await enrichIremboTerritories(feed.agents)).filter((item) => req.user.role !== 'TC' || !item.isOnHold), districts).find((item) => item.id === String(req.params.id));
    if (!agent) return res.status(404).json({ error: 'Irembo agent was not found in your assigned areas.' });
    res.json({ data: agent, fetchedAt: feed.fetchedAt, stale: feed.stale });
  } catch (error) {
    console.error('Irembo agent detail error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load this Irembo agent.' });
  }
});

router.get('/moola-plus/agents/:id', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [registry, districts] = await Promise.all([fetchDdinAgentData(), allowedNetworkDistricts(req.user)]);
    const agent = (await withMoolaFieldLocations(registry.agents, districts, req.user.role === 'TC')).find((item) => item.id === String(req.params.id));
    if (!agent) return res.status(404).json({ error: 'Moola+ agent was not found in your assigned areas.' });
    const lastQualifiedVisitByAgent = await latestQualifiedVisits(prisma, 'MOOLA_PLUS', [String(agent.id)]);
    res.json({ data: {
      ...shapeMoolaAgent(agent, ['ADMIN', 'MANAGER'].includes(req.user.role)),
      ...coverageState(lastQualifiedVisitByAgent.get(String(agent.id))),
    }, fetchedAt: registry.fetchedAt, stale: registry.stale });
  } catch (error) {
    console.error('DDIN agent registry detail error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load this Moola+ agent.' });
  }
});

router.get('/irembo/activity', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const [feed, districts] = await Promise.all([
      fetchIremboActivityData(req.query.refresh === 'true'),
      allowedNetworkDistricts(req.user),
    ]);
    const scoped = scopedMoolaAgents(await enrichIremboTerritories(feed.agents), districts);
    const agents = filterNetworkAgents(scoped, req.query);
    const summary = getIremboActivitySummary(agents, feed.fetchedAt, feed.stale);
    summary.filters = getNetworkFilterOptions(scoped, await assignedTcFilterLocations(req.user));
    summary.performance = await getPerformanceSnapshot(agents, req.user);
    res.json(summary);
  } catch (error) {
    console.error('Irembo transaction feed error:', error.name || 'Error');
    res.status(502).json({ error: 'Could not load Irembo transaction activity.' });
  }
});

router.get('/dashboard', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const scope = await visitScope(req.user);
    const agentScope = req.user.role === 'TC'
      ? { territoryId: scope.territoryId, isOnHold: false, isDemo: false }
      : req.user.role === 'CHAMPION' ? { championId: req.user.id, isOnHold: false, isDemo: false } : { isOnHold: false, isDemo: false };
    const todayKey = kigaliDateKey(new Date());
    const selected = selectedDateWindow(String(req.query.fromDate || ''), String(req.query.toDate || ''), todayKey);
    if (selected.error) return res.status(400).json({ error: selected.error });
    const range = selected.range;
    const dateRanges = { selected: serializableRange(range) };
    const [totalAgents, totalActiveAgents, row] = await Promise.all([
      prisma.agent.count({ where: agentScope }),
      prisma.agent.count({ where: { ...agentScope, status: 'ACTIVE', isOnHold: false } }),
      prisma.$queryRaw`
          SELECT
            COUNT(*) FILTER (WHERE v."countsForMetrics" = TRUE) AS "totalVisits",
            COUNT(*) FILTER (WHERE v."countsForMetrics" = TRUE AND v."visitStatus"::text IN ('COMPLETED', 'FLAGGED')) AS "completedVisits",
            COUNT(DISTINCT v."agentId") FILTER (WHERE v."countsForMetrics" = TRUE AND v."visitStatus"::text IN ('COMPLETED', 'FLAGGED')) AS "uniqueAgentsVisited",
            COUNT(*) FILTER (WHERE v."countsForMetrics" = TRUE AND v."visitStatus"::text IN ('COMPLETED', 'FLAGGED') AND v."locationStatus"::text = 'VERIFIED') AS "verifiedVisits",
            COUNT(*) FILTER (WHERE v."countsForMetrics" = TRUE AND (v."visitStatus"::text = 'FLAGGED' OR v."locationStatus"::text IS DISTINCT FROM 'VERIFIED')) AS "flaggedVisitsCount",
            AVG(v."distanceMeters") FILTER (WHERE v."countsForMetrics" = TRUE) AS "averageDistance"
          FROM "Visit" v
          WHERE v."visitDate" >= ${range.gte} AND v."visitDate" < ${range.lt}
            AND v."network"::text = 'IREMBO'
            AND (${req.user.role !== 'TC'} OR v."territoryId" IN (
              SELECT assignment."territoryId"
              FROM "TcTerritoryAssignment" assignment
              WHERE assignment."tcId" = ${req.user.id}::uuid AND assignment."isActive" = TRUE
            ))
            AND (${req.user.role !== 'CHAMPION'} OR EXISTS (
              SELECT 1 FROM "Agent" a
              WHERE a."id" = v."agentId" AND a."championId" = ${req.user.id}::uuid
            ))
        `,
    ]);
    const totalVisits = Number(row.totalVisits);
    const completedVisits = Number(row.completedVisits);
    const uniqueAgentsVisited = Number(row.uniqueAgentsVisited);
    const verifiedVisits = Number(row.verifiedVisits);
    const averageDistance = row.averageDistance == null ? null : Number(row.averageDistance);
    const stats = { selected: {
      totalVisits, completedVisits, totalAgents, totalActiveAgents,
      coverageRate: totalActiveAgents ? `${(uniqueAgentsVisited / totalActiveAgents * 100).toFixed(2)}%` : '0%',
      verifiedVisitRate: completedVisits ? `${(verifiedVisits / completedVisits * 100).toFixed(2)}%` : '0%',
      flaggedVisitsCount: Number(row.flaggedVisitsCount),
      averageDistance: averageDistance == null || !Number.isFinite(averageDistance) ? '0m' : `${averageDistance.toFixed(2)}m`,
    } };
    const fieldActivity = [];
    if (['TC', 'ADMIN'].includes(req.user.role)) {
      const actionNames = [
        'CAPTURE_FIRST_VISIT_LOCATION', 'CAPTURE_AGENT_LOCATION', 'COMPLETE_AGENT_FIRST_VISIT',
        'REQUEST_AGENT_TRANSFER', 'COMPLETE_AGENT_TRANSFER_LOCATION', 'COMPLETE_AGENT_TRANSFER', 'ADMIN_RELOCATE_AGENT',
      ];
      const auditLogs = await prisma.auditLog.findMany({
        where: {
          action: { in: actionNames }, resourceType: 'Agent', createdAt: range,
          ...(req.user.role === 'TC' ? { userId: req.user.id } : { user: { is: { role: 'TC' } } }),
        },
        include: { user: { select: { id: true, firstName: true, lastName: true, username: true, role: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 15,
      });
      const agentIds = [...new Set(auditLogs.map((entry) => entry.resourceId).filter(Boolean))];
      const territoryIds = [...new Set(auditLogs.flatMap((entry) => [entry.details?.territoryId, entry.details?.toTerritoryId, entry.details?.fromTerritoryId]).filter(Boolean))];
      const sectorIds = [...new Set(auditLogs.flatMap((entry) => [entry.details?.sectorId, entry.details?.toSectorId]).filter(Boolean))];
      const cellIds = [...new Set(auditLogs.flatMap((entry) => [entry.details?.cellId, entry.details?.toCellId]).filter(Boolean))];
      const villageIds = [...new Set(auditLogs.flatMap((entry) => [entry.details?.villageId, entry.details?.toVillageId]).filter(Boolean))];
      const [agents, territories, sectors, cells, villages] = await Promise.all([
        agentIds.length ? prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, name: true, agentId: true } }) : [],
        territoryIds.length ? prisma.territory.findMany({ where: { id: { in: territoryIds } }, select: { id: true, name: true } }) : [],
        sectorIds.length ? prisma.territory.findMany({ where: { id: { in: sectorIds } }, select: { id: true, name: true } }) : [],
        cellIds.length ? prisma.territory.findMany({ where: { id: { in: cellIds } }, select: { id: true, name: true } }) : [],
        villageIds.length ? prisma.territory.findMany({ where: { id: { in: villageIds } }, select: { id: true, name: true } }) : [],
      ]);
      const agentById = new Map(agents.map((agent) => [agent.id, agent]));
      const territoryById = new Map(territories.map((territory) => [territory.id, territory.name]));
      const sectorById = new Map(sectors.map((territory) => [territory.id, territory.name]));
      const cellById = new Map(cells.map((territory) => [territory.id, territory.name]));
      const villageById = new Map(villages.map((territory) => [territory.id, territory.name]));
      const actionLabels = {
        CAPTURE_FIRST_VISIT_LOCATION: 'First-visit location recorded',
        CAPTURE_AGENT_LOCATION: 'Agent GPS location recorded',
        COMPLETE_AGENT_FIRST_VISIT: 'First visit completed',
        REQUEST_AGENT_TRANSFER: 'Agent transfer requested',
        COMPLETE_AGENT_TRANSFER_LOCATION: 'Destination location recorded',
        COMPLETE_AGENT_TRANSFER: 'Agent transfer completed',
        ADMIN_RELOCATE_AGENT: 'Administrator relocated agent',
      };
      for (const entry of auditLogs) {
        const details = entry.details || {};
        const agent = agentById.get(entry.resourceId);
        const territoryId = details.toTerritoryId || details.territoryId || details.fromTerritoryId;
        const actorName = [entry.user?.firstName, entry.user?.lastName].filter(Boolean).join(' ') || entry.user?.username || 'Coordinator';
        fieldActivity.push({
          id: entry.id, action: entry.action, label: actionLabels[entry.action] || 'Field update',
          agentName: details.agentName || agent?.name || 'Agent', agentCode: details.agentCode || agent?.agentId || '',
          tcName: actorName, tcRole: entry.user?.role, territoryName: details.toTerritoryName || territoryById.get(territoryId) || 'Territory',
          sectorName: details.sectorName || sectorById.get(details.toSectorId || details.sectorId) || '',
          cellName: details.cellName || cellById.get(details.toCellId || details.cellId) || '',
          villageName: details.villageName || villageById.get(details.toVillageId || details.villageId) || '',
          createdAt: entry.createdAt,
        });
      }
    }

    res.json({ stats, dateRanges, selectedRange: { fromDate: selected.fromDate, toDate: selected.toDate }, fieldActivity });
  } catch (error) {
    console.error('Dashboard error:', error);
    res.status(500).json({ error: 'Could not load dashboard data.' });
  }
});

router.get('/visits', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const { fromDate, toDate, tcId, territoryId, agentId, externalAgentId, status, unverifiedOnly } = req.query;
    const requestedPage = Number.parseInt(req.query.page, 10);
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const safePage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
    const baseWhere = { ...await visitScope(req.user) };
    const visitDate = dateFilter(fromDate, toDate);
    if (visitDate) baseWhere.visitDate = visitDate;
    if (tcId && ['ADMIN', 'MANAGER'].includes(req.user.role)) baseWhere.tcId = tcId;
    if (territoryId && ['ADMIN', 'MANAGER'].includes(req.user.role)) baseWhere.territoryId = territoryId;
    if (agentId) baseWhere.agentId = agentId;
    if (externalAgentId) baseWhere.externalAgentId = String(externalAgentId);
    if (['IREMBO', 'MOOLA_PLUS'].includes(String(req.query.network || '').toUpperCase())) baseWhere.network = String(req.query.network).toUpperCase();
    if (status) baseWhere.visitStatus = status.toUpperCase();
    const where = { ...baseWhere };
    if (unverifiedOnly === 'true') where.locationStatus = { not: 'VERIFIED' };
    const total = await prisma.visit.count({ where });
    const pages = Math.ceil(total / limit);
    const page = Math.min(safePage, Math.max(pages, 1));
    const [data, completedCount, verifiedCount, flaggedCount, photoCount] = await Promise.all([
      prisma.visit.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true, visitId: true, network: true, agentId: true, externalAgentId: true, externalAgentName: true, externalAgentCode: true, tcId: true, territoryId: true,
          visitDate: true, checkInTime: true, distanceMeters: true, gpsAccuracyMeters: true,
          locationStatus: true, visitStatus: true, countsForMetrics: true,
          agent: { select: { id: true, agentId: true, name: true } },
          tc: { select: { id: true, firstName: true, lastName: true, username: true } },
        },
        orderBy: [{ visitDate: 'desc' }, { id: 'desc' }],
      }),
      prisma.visit.count({ where: { AND: [baseWhere, { countsForMetrics: true, visitStatus: { in: ['COMPLETED', 'FLAGGED'] } }] } }),
      prisma.visit.count({ where: { AND: [baseWhere, { countsForMetrics: true, visitStatus: { in: ['COMPLETED', 'FLAGGED'] }, locationStatus: 'VERIFIED' }] } }),
      prisma.visit.count({ where: { AND: [baseWhere, { countsForMetrics: true, OR: [{ visitStatus: 'FLAGGED' }, { locationStatus: { not: 'VERIFIED' } }] }] } }),
      prisma.visit.count({ where: { AND: [baseWhere, { countsForMetrics: true, photos: { some: {} } }] } }),
    ]);
    const metricVisitWhere = { AND: [baseWhere, { countsForMetrics: true, visitStatus: { in: ['COMPLETED', 'FLAGGED'] } }] };
    const uniqueAgentGroups = await prisma.visit.groupBy({
      by: [String(req.query.network || '').toUpperCase() === 'MOOLA_PLUS' ? 'externalAgentId' : 'agentId'],
      where: metricVisitWhere,
    });
    const totalCounted = await prisma.visit.count({ where: { AND: [baseWhere, { countsForMetrics: true }] } });
    const allNetworkVisitCount = await prisma.visit.count({ where: baseWhere });
    res.json({
      data,
      meta: { total, page, limit, pages },
      summary: {
        total: totalCounted,
        uniqueAgentsVisited: uniqueAgentGroups.filter((group) => String(group.externalAgentId ?? group.agentId ?? '')).length,
        followUps: Math.max(0, allNetworkVisitCount - totalCounted),
        completed: completedCount, verified: verifiedCount, flagged: flaggedCount, photoVisits: photoCount,
      },
    });
  } catch (error) {
    console.error('Visits report error:', error);
    res.status(500).json({ error: 'Could not load visit report data.' });
  }
});

router.get('/movements', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  try {
    const todayKey = kigaliDateKey(new Date());
    const selected = selectedDateWindow(String(req.query.fromDate || ''), String(req.query.toDate || ''), todayKey);
    if (selected.error) return res.status(400).json({ error: selected.error });

    const requestedAt = { gte: selected.range.gte, lt: selected.range.lt };
    const territoryId = String(req.query.territoryId || '').trim();
    const tcId = String(req.query.tcId || '').trim();
    const kindFilter = ['TRANSFER', 'RELOCATION'].includes(String(req.query.kind || '').toUpperCase())
      ? String(req.query.kind).toUpperCase() : 'ALL';
    const statusFilter = String(req.query.status || '').trim().toUpperCase();
    const allowedStatuses = new Set(['PENDING', 'ACCEPTED_GPS_PENDING', 'COMPLETED', 'APPROVED', 'REJECTED', 'ON_HOLD', 'CANCELLED']);
    const safeStatus = allowedStatuses.has(statusFilter) ? statusFilter : 'ALL';
    const search = String(req.query.search || '').trim().toLocaleLowerCase();
    const sortBy = ['DATE_ASC', 'TERRITORY', 'TC', 'AGENT'].includes(String(req.query.sortBy || '').toUpperCase())
      ? String(req.query.sortBy).toUpperCase() : 'DATE_DESC';
    const requestedPage = Number(req.query.page || 1);
    const safePage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limit = 25;

    const territoryScope = territoryId
      ? { OR: [{ fromTerritoryId: territoryId }, { toTerritoryId: territoryId }] }
      : {};
    const transferWhere = {
      requestedAt,
      ...(tcId ? { requestedByTcId: tcId } : {}),
      ...territoryScope,
    };
    const relocationWhere = {
      requestedAt,
      ...(tcId ? { requestedByTcId: tcId } : {}),
      ...territoryScope,
    };
    const auditWhere = { action: 'ADMIN_RELOCATE_AGENT', resourceType: 'Agent', createdAt: requestedAt };
    const locationDetailAuditWhere = { action: 'SAVE_TC_AGENT_LOCATION_DETAILS', resourceType: 'Agent', createdAt: requestedAt };
    const relocationAuditWhere = { action: 'REQUEST_AGENT_RELOCATION', resourceType: 'Agent', createdAt: requestedAt };

    const [transfers, relocations, adminMoves, territoryOptions, coordinatorOptions, locationDetailAudits, relocationAudits] = await Promise.all([
      prisma.agentTransfer.findMany({
        where: transferWhere,
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        include: {
          agent: { select: { id: true, agentId: true, name: true, phoneNumber: true } },
          fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
          requestedByTc: { select: { id: true, firstName: true, lastName: true, username: true } },
          recipientTc: { select: { firstName: true, lastName: true, username: true } },
        },
      }),
      prisma.agentRelocationRequest.findMany({
        where: relocationWhere,
        orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
        include: {
          agent: { select: { id: true, agentId: true, name: true, phoneNumber: true } },
          fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
          requestedByTc: { select: { id: true, firstName: true, lastName: true, username: true } },
          reviewedBy: { select: { firstName: true, lastName: true, username: true } },
        },
      }),
      tcId ? Promise.resolve([]) : prisma.auditLog.findMany({
        where: auditWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { user: { select: { firstName: true, lastName: true, username: true } } },
      }),
      prisma.territory.findMany({
        where: { type: 'DISTRICT', isActive: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      prisma.user.findMany({
        where: { role: 'TC', isActive: true },
        select: { id: true, firstName: true, lastName: true, username: true },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { username: 'asc' }],
      }),
      prisma.auditLog.findMany({
        where: locationDetailAuditWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 1000,
        include: { user: { select: { firstName: true, lastName: true, username: true } } },
      }),
      prisma.auditLog.findMany({
        where: relocationAuditWhere,
        select: { details: true },
        take: 1000,
      }),
    ]);

    const locationVenueAudits = locationDetailAudits.filter(({ details }) => isVenueAssignmentAudit(details));
    const relocationAuditById = new Map(relocationAudits.map(({ details }) => [details?.requestId, details]).filter(([id]) => id));
    const moveAgentIds = [...new Set([
      ...adminMoves.map(({ resourceId }) => resourceId),
      ...locationVenueAudits.map(({ resourceId }) => resourceId),
    ].filter(Boolean))];
    const detailTerritoryIds = [...new Set([
      ...relocations.flatMap(({ toTerritoryId, toSectorId, toCellId, toVillageId }) => [toTerritoryId, toSectorId, toCellId, toVillageId]),
      ...adminMoves.flatMap(({ details }) => [details?.fromTerritoryId, details?.toTerritoryId, details?.fromSectorId, details?.toSectorId, details?.fromCellId, details?.toCellId, details?.fromVillageId, details?.toVillageId]),
      ...locationVenueAudits.flatMap(({ details }) => [
        details?.from?.territoryId, details?.from?.sectorId, details?.from?.cellId, details?.from?.villageId,
        details?.to?.territoryId, details?.to?.sectorId, details?.to?.cellId, details?.to?.villageId,
      ]),
    ].filter(Boolean))];
    const [moveAgents, moveTerritories] = await Promise.all([
      moveAgentIds.length ? prisma.agent.findMany({ where: { id: { in: moveAgentIds } }, select: { id: true, agentId: true, name: true, phoneNumber: true } }) : [],
      detailTerritoryIds.length ? prisma.territory.findMany({ where: { id: { in: detailTerritoryIds } }, select: { id: true, name: true } }) : [],
    ]);
    const agentById = new Map(moveAgents.map((agent) => [agent.id, agent]));
    const territoryById = new Map(moveTerritories.map((territory) => [territory.id, territory.name]));
    const personName = (person) => [person?.firstName, person?.lastName].filter(Boolean).join(' ') || person?.username || '—';

    const rows = [
      ...transfers.map((item) => ({
        id: 'transfer-' + item.id, kind: 'TRANSFER', agentName: item.agent.name, agentNumber: item.agent.agentId,
        agentId: item.agent.id, phoneNumber: item.agent.phoneNumber,
        from: item.fromTerritory.name, to: item.toTerritory.name,
        fromTerritoryId: item.fromTerritoryId, toTerritoryId: item.toTerritoryId,
        requestedByTcId: item.requestedByTcId,
        requestedBy: personName(item.requestedByTc), reviewedBy: item.acceptedAt ? personName(item.recipientTc) : '—',
        status: item.status === 'COMPLETED' ? 'COMPLETED' : item.acceptedAt ? 'ACCEPTED_GPS_PENDING' : item.status,
        requestedAt: item.requestedAt, reviewedAt: item.acceptedAt || item.reviewedAt, completedAt: item.completedAt, reason: item.reason || '',
      })),
      ...relocations.map((item) => ({
        id: 'relocation-' + item.id, kind: 'RELOCATION', recordType: 'REQUEST', agentName: item.agent.name, agentNumber: item.agent.agentId,
        agentId: item.agent.id, phoneNumber: item.agent.phoneNumber, from: item.fromTerritory.name,
        to: [item.toTerritory.name, item.toSectorId, item.toCellId, item.toVillageId].map((value) => territoryById.get(value) || value).filter(Boolean).concat(item.toVenue ? [item.toVenue] : []).join(' · '),
        fromTerritoryId: item.fromTerritoryId, toTerritoryId: item.toTerritoryId,
        requestedByTcId: item.requestedByTcId,
        requestedBy: personName(item.requestedByTc), reviewedBy: item.reviewedBy ? personName(item.reviewedBy) : '—',
        status: item.status, requestedAt: item.requestedAt, reviewedAt: item.reviewedAt, completedAt: item.reviewedAt, reason: item.reason || '',
        destinationVenue: item.toVenue || '',
        changeType: (() => {
          const details = relocationAuditById.get(item.id);
          const from = details?.from || {};
          const to = details?.to || {};
          return from.villageId && from.villageId === to.villageId && from.sectorId === to.sectorId && from.cellId === to.cellId
            && String(from.venue || '').trim() !== String(to.venue || '').trim() ? 'VENUE_ASSIGNMENT' : 'LOCATION_RELOCATION';
        })(),
      })),
      ...adminMoves.map((entry) => {
        const details = entry.details || {};
        const agent = agentById.get(entry.resourceId) || {};
        const actor = personName(entry.user);
        const path = (prefix) => [details[prefix + 'TerritoryId'], details[prefix + 'SectorId'], details[prefix + 'CellId'], details[prefix + 'VillageId']].map((id) => territoryById.get(id)).filter(Boolean).join(' · ');
        return {
          id: 'admin-' + entry.id, kind: 'ADMIN_RELOCATION', agentName: details.agentName || agent.name || 'Agent',
          agentNumber: details.agentCode || agent.agentId || '', agentId: entry.resourceId, phoneNumber: agent.phoneNumber || '',
          from: path('from') || territoryById.get(details.fromTerritoryId) || '—',
          to: path('to') || territoryById.get(details.toTerritoryId) || '—',
          fromTerritoryId: details.fromTerritoryId || '', toTerritoryId: details.toTerritoryId || '',
          requestedByTcId: '',
          requestedBy: actor, reviewedBy: actor, status: 'COMPLETED',
          requestedAt: entry.createdAt, reviewedAt: entry.createdAt, completedAt: entry.createdAt, reason: details.reason || '',
        };
      }),
      ...locationVenueAudits.map((entry) => {
        const details = entry.details || {};
        const agent = agentById.get(entry.resourceId) || {};
        const actor = personName(entry.user);
        const from = details.from || {};
        const to = details.to || {};
        const path = (location) => [location?.territoryId, location?.sectorId, location?.cellId, location?.villageId]
          .map((id) => territoryById.get(id)).filter(Boolean);
        const fromTerritoryId = from.territoryId || to.territoryId || '';
        const toTerritoryId = to.territoryId || from.territoryId || '';
        return {
          id: 'venue-' + entry.id, kind: 'RELOCATION', recordType: 'AUDIT', changeType: 'VENUE_ASSIGNMENT',
          agentName: details.agentName || agent.name || 'Agent', agentNumber: details.agentCode || agent.agentId || '',
          agentId: entry.resourceId, phoneNumber: agent.phoneNumber || '',
          from: [...path(from), ...(String(from.venue || '').trim() ? [String(from.venue).trim()] : [])].join(' · '),
          to: [...path(to), ...(String(to.venue || '').trim() ? [String(to.venue).trim()] : [])].join(' · '),
          fromTerritoryId, toTerritoryId, requestedByTcId: entry.userId,
          requestedBy: actor, reviewedBy: '—', status: 'COMPLETED',
          requestedAt: entry.createdAt, reviewedAt: null, completedAt: entry.createdAt,
          reason: 'Venue assignment recorded with the agent’s field location.',
        };
      }),
    ];

    const filteredRows = rows.filter((event) => {
      if (kindFilter === 'TRANSFER' && event.kind !== 'TRANSFER') return false;
      if (kindFilter === 'RELOCATION' && event.kind === 'TRANSFER') return false;
      if (safeStatus !== 'ALL' && event.status !== safeStatus) return false;
      if (territoryId && event.fromTerritoryId !== territoryId && event.toTerritoryId !== territoryId) return false;
      if (tcId && event.requestedByTcId !== tcId) return false;
      if (search) {
        const searchable = [event.agentName, event.agentNumber, event.phoneNumber, event.from, event.to, event.requestedBy, event.reviewedBy, event.status, event.reason].join(' ').toLocaleLowerCase();
        if (!searchable.includes(search)) return false;
      }
      return true;
    });

    const compareText = (left, right) => String(left || '').localeCompare(String(right || ''), undefined, { sensitivity: 'base' });
    filteredRows.sort((left, right) => {
      if (sortBy === 'DATE_ASC') return new Date(left.requestedAt) - new Date(right.requestedAt) || compareText(left.id, right.id);
      if (sortBy === 'TERRITORY') return compareText(left.from, right.from) || compareText(left.to, right.to) || (new Date(right.requestedAt) - new Date(left.requestedAt));
      if (sortBy === 'TC') return compareText(left.requestedBy, right.requestedBy) || (new Date(right.requestedAt) - new Date(left.requestedAt));
      if (sortBy === 'AGENT') return compareText(left.agentName, right.agentName) || (new Date(right.requestedAt) - new Date(left.requestedAt));
      return new Date(right.requestedAt) - new Date(left.requestedAt) || compareText(right.id, left.id);
    });

    const progressAssignments = await prisma.tcTerritoryAssignment.findMany({
      where: { isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } }, tc: { is: { role: 'TC', isActive: true } } },
      select: { tcId: true, territoryId: true, territory: { select: { id: true, name: true } }, tc: { select: { id: true, firstName: true, lastName: true, username: true } } },
    });
    const progressTcIds = [...new Set(progressAssignments.filter(({ tc }) => !isTransferRecipientExcluded(tc)).map(({ tcId }) => tcId))];
    const assignmentsByTc = new Map();
    for (const assignment of progressAssignments) {
      if (isTransferRecipientExcluded(assignment.tc)) continue;
      if (tcId && assignment.tcId !== tcId) continue;
      if (territoryId && assignment.territoryId !== territoryId) continue;
      const row = assignmentsByTc.get(assignment.tcId) || {
        id: assignment.tcId,
        name: [assignment.tc.firstName, assignment.tc.lastName].filter(Boolean).join(' ') || assignment.tc.username,
        territoryIds: new Set(),
        territoryNames: new Set(),
      };
      row.territoryIds.add(assignment.territoryId);
      row.territoryNames.add(normalizeDistrictName(assignment.territory.name));
      assignmentsByTc.set(assignment.tcId, row);
    }

    const currentRosterByTerritory = new Map();
    const rosterAgentByCode = new Map();
    const addRosterAgent = (districtName, code, venue = '', localAgentId = '') => {
      const districtKey = normalizeDistrictName(districtName);
      const agentKey = agentCodeKey(code);
      if (!districtKey || !agentKey) return;
      const ids = currentRosterByTerritory.get(districtKey) || new Set();
      ids.add(agentKey);
      currentRosterByTerritory.set(districtKey, ids);
      const existing = rosterAgentByCode.get(agentKey) || {};
      const currentVenue = hasAssignedVenue(existing) ? existing.venue : '';
      const nextVenue = hasAssignedVenue({ venue }) ? String(venue).trim() : '';
      rosterAgentByCode.set(agentKey, {
        venue: currentVenue || nextVenue,
        localAgentId: existing.localAgentId || localAgentId || '',
      });
    };
    let externalRosterLoaded = false;
    try {
      const feed = await fetchIremboActivityData();
      const agents = await enrichIremboTerritories(feed.agents);
      for (const agent of agents) {
        if (!agent.isOnHold) addRosterAgent(agent.district, agent.agentId || agent.id, agent.venue, agent.localAgentId);
      }
      externalRosterLoaded = true;
    } catch { /* Use the local roster only when the external feed is unavailable. */ }
    if (!externalRosterLoaded) {
      const allProgressTerritoryIds = [...new Set(progressAssignments.map(({ territoryId }) => territoryId))];
      if (allProgressTerritoryIds.length) {
        const localProgressRoster = await prisma.agent.findMany({
          where: { territoryId: { in: allProgressTerritoryIds }, status: 'ACTIVE', isOnHold: false, isDemo: false },
          select: { id: true, agentId: true, venue: true, territory: { select: { name: true } } },
        });
        for (const agent of localProgressRoster) addRosterAgent(agent.territory?.name, agent.agentId, agent.venue, agent.id);
      }
    }
    const progressTerritoryIds = [...new Set(progressAssignments.map(({ territoryId }) => territoryId))];
    const acceptedRosterTransfers = progressTcIds.length && progressTerritoryIds.length ? await prisma.agentTransfer.findMany({
      where: {
        recipientTcId: { in: progressTcIds }, toTerritoryId: { in: progressTerritoryIds },
        status: { in: ['PENDING', 'COMPLETED'] }, acceptedAt: { not: null },
      },
      select: {
        toTerritory: { select: { name: true } },
        agent: { select: { id: true, agentId: true, venue: true, isOnHold: true, status: true, territoryId: true, territory: { select: { name: true } } } },
      },
    }) : [];
    for (const transfer of acceptedRosterTransfers) {
      const agent = transfer.agent;
      if (!agent || agent.isOnHold || agent.status !== 'ACTIVE' || !progressTerritoryIds.includes(agent.territoryId)) continue;
      addRosterAgent(agent.territory?.name || transfer.toTerritory?.name, agent.agentId, agent.venue, agent.id);
    }
    const progressLocalAgentIds = [...new Set([...rosterAgentByCode.values()].map(({ localAgentId }) => localAgentId).filter(Boolean))];
    const [progressTransfers, progressRelocations, progressVenueAudits, progressAdminAudits] = progressLocalAgentIds.length ? await Promise.all([
      prisma.agentTransfer.findMany({
        where: {
          agentId: { in: progressLocalAgentIds },
          OR: [
            { status: 'COMPLETED' },
            ...(progressTcIds.length ? [{ requestedByTcId: { in: progressTcIds }, status: { in: ['PENDING', 'ON_HOLD'] } }] : []),
            ...(progressTcIds.length ? [{ recipientTcId: { in: progressTcIds }, status: { in: ['PENDING', 'COMPLETED'] }, acceptedAt: { not: null } }] : []),
          ],
        },
        select: { requestedByTcId: true, recipientTcId: true, acceptedAt: true, agentId: true, status: true, requestedAt: true, reviewedAt: true, completedAt: true },
      }),
      prisma.agentRelocationRequest.findMany({
        where: {
          agentId: { in: progressLocalAgentIds },
          OR: [
            { status: 'APPROVED' },
            ...(progressTcIds.length ? [{ requestedByTcId: { in: progressTcIds }, status: 'PENDING' }] : []),
          ],
        },
        select: { requestedByTcId: true, agentId: true, status: true, requestedAt: true, reviewedAt: true },
      }),
      prisma.auditLog.findMany({
        where: { resourceId: { in: progressLocalAgentIds }, action: 'SAVE_TC_AGENT_LOCATION_DETAILS', resourceType: 'Agent' },
        select: { userId: true, resourceId: true, createdAt: true, details: true },
      }),
      prisma.auditLog.findMany({
        where: { resourceId: { in: progressLocalAgentIds }, action: 'ADMIN_RELOCATE_AGENT', resourceType: 'Agent' },
        select: { resourceId: true, createdAt: true },
      }),
    ]) : [[], [], [], []];
    const progressEventsByAgentId = new Map();
    const addProgressEvent = (agentId, event) => {
      const events = progressEventsByAgentId.get(agentId) || [];
      events.push(event);
      progressEventsByAgentId.set(agentId, events);
    };
    for (const transfer of progressTransfers) {
      // Keep the original transfer event (including COMPLETED status) just as the
      // TC tracker does. An accepted transfer is an additional pending-location
      // event for its recipient, not a replacement for the transfer's true status.
      addProgressEvent(transfer.agentId, {
        ...transfer, kind: 'TRANSFER', successful: transfer.status === 'COMPLETED',
        pending: ['PENDING', 'ON_HOLD'].includes(transfer.status),
      });
      if (transfer.acceptedAt && transfer.recipientTcId && ['PENDING', 'COMPLETED'].includes(transfer.status)) {
        addProgressEvent(transfer.agentId, {
          kind: 'TRANSFER', requestedByTcId: transfer.recipientTcId, requestedAt: transfer.acceptedAt,
          successful: false, pending: true,
        });
      }
    }
    for (const relocation of progressRelocations) addProgressEvent(relocation.agentId, {
      ...relocation, kind: 'RELOCATION', successful: relocation.status === 'APPROVED',
      pending: relocation.status === 'PENDING',
    });
    for (const audit of progressVenueAudits) {
      if (isVenueAssignmentAudit(audit.details)) addProgressEvent(audit.resourceId, {
        requestedByTcId: audit.userId, requestedAt: audit.createdAt, completedAt: audit.createdAt,
        kind: 'RELOCATION', successful: true, pending: false,
      });
    }
    for (const audit of progressAdminAudits) addProgressEvent(audit.resourceId, {
      requestedAt: audit.createdAt, completedAt: audit.createdAt,
      kind: 'RELOCATION', successful: true, pending: false,
    });
    const progressByTc = [...assignmentsByTc.values()].map((assignment) => {
      const denominator = new Set();
      for (const districtName of assignment.territoryNames) {
        for (const agentCode of currentRosterByTerritory.get(districtName) || []) denominator.add(agentCode);
      }
      const statusCounts = { MOVED: 0, PENDING: 0, NOT_MOVED: 0 };
      for (const agentCode of denominator) {
        const rosterAgent = rosterAgentByCode.get(agentCode) || {};
        const allEvents = progressEventsByAgentId.get(rosterAgent.localAgentId) || [];
        const events = allEvents.filter((event) => !event.pending || event.requestedByTcId === assignment.id);
        const { status } = movementStatusForAgent(rosterAgent, events);
        statusCounts[status] += 1;
      }
      const totalAgents = denominator.size;
      return {
        tcId: assignment.id,
        name: assignment.name,
        assignedDistricts: assignment.territoryNames.size,
        movedAgents: statusCounts.MOVED,
        pendingAgents: statusCounts.PENDING,
        totalAgents,
        remainingAgents: statusCounts.NOT_MOVED,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));

    const transferRows = filteredRows.filter((event) => event.kind === 'TRANSFER');
    const tcRelocationRows = filteredRows.filter((event) => event.kind === 'RELOCATION');
    const relocationRequestCount = tcRelocationRows.filter((event) => event.recordType === 'REQUEST').length;
    // Request rows can themselves be venue-only relocations. Count them in the
    // request bucket; this bucket is only for separate saved-location audit rows,
    // so the two displayed breakdown numbers add up to the total relocation rows.
    const venueAssignmentCount = tcRelocationRows.filter((event) => event.recordType === 'AUDIT' && event.changeType === 'VENUE_ASSIGNMENT').length;
    const adminRelocationRows = filteredRows.filter((event) => event.kind === 'ADMIN_RELOCATION');
    const transferRequests = transferRows.length;
    const transfersCompleted = transferRows.filter((event) => event.status === 'COMPLETED').length;
    const transfersAccepted = transfersCompleted + transferRows.filter((event) => event.status === 'ACCEPTED_GPS_PENDING').length;
    const transfersAwaitingReview = transferRows.filter((event) => event.status === 'PENDING').length;
    const reviewedRelocations = tcRelocationRows.filter((event) => ['APPROVED', 'REJECTED'].includes(event.status));
    const relocationsApproved = tcRelocationRows.filter((event) => event.status === 'APPROVED').length;
    const relocationsRejected = tcRelocationRows.filter((event) => event.status === 'REJECTED').length;
    const requestedPageCount = Math.ceil(filteredRows.length / limit);
    const page = Math.min(safePage, Math.max(requestedPageCount, 1));

    res.json({
      selectedRange: { fromDate: selected.fromDate, toDate: selected.toDate },
      selectedFilters: { territoryId, tcId, kind: kindFilter, status: safeStatus, search, sortBy },
      filters: { territories: territoryOptions, coordinators: coordinatorOptions.map((tc) => ({ ...tc, name: personName(tc) })) },
      meta: { total: filteredRows.length, page, limit, pages: requestedPageCount },
      summary: {
        transferRequests,
        transfersAccepted,
        transfersCompleted,
        transfersAwaitingReview,
        transferAcceptanceRate: transferRequests ? Number((transfersAccepted / transferRequests * 100).toFixed(1)) : 0,
        transferCompletionRate: transfersAccepted ? Number((transfersCompleted / transfersAccepted * 100).toFixed(1)) : 0,
        relocationRequests: relocationRequestCount,
        relocationsIncludingVenueAssignments: tcRelocationRows.length,
        venueAssignments: venueAssignmentCount,
        relocationsApproved,
        relocationsRejected,
        relocationsAwaitingReview: tcRelocationRows.filter((event) => event.status === 'PENDING').length,
        relocationApprovalRate: reviewedRelocations.length ? Number((relocationsApproved / reviewedRelocations.length * 100).toFixed(1)) : 0,
        tcRelocations: tcRelocationRows.length,
        adminRelocations: adminRelocationRows.length,
        totalRelocations: tcRelocationRows.length + adminRelocationRows.length,
        totalMovements: filteredRows.length,
      },
      progress: progressByTc,
      events: filteredRows.slice((page - 1) * limit, page * limit),
    });
  } catch (error) {
    console.error('Movement report error:', error.code || error.name);
    res.status(500).json({ error: 'Could not load transfer and relocation activity.' });
  }
});

router.get('/movements/:eventKey', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const match = String(req.params.eventKey || '').match(/^(moola-transfer|moola-relocation|moola-admin|moola-venue|transfer|relocation|admin|venue)-([0-9a-f-]{36})$/i);
    if (!match) return res.status(400).json({ error: 'This movement link is not valid.' });
    const [, eventType, id] = match;
    const personName = (person) => [person?.firstName, person?.lastName].filter(Boolean).join(' ') || person?.username || '—';
    let event;
    if (eventType === 'transfer') {
      const item = await prisma.agentTransfer.findUnique({ where: { id }, include: {
        agent: { select: { id: true, agentId: true, name: true, phoneNumber: true } },
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } },
        recipientTc: { select: { firstName: true, lastName: true, username: true } },
      } });
      if (!item) return res.status(404).json({ error: 'This transfer was not found.' });
      event = {
        id: `transfer-${item.id}`, kind: 'TRANSFER', agentId: item.agent.id, agentName: item.agent.name,
        agentNumber: item.agent.agentId, phoneNumber: item.agent.phoneNumber, from: item.fromTerritory?.name || 'Unrecorded district',
        to: item.toTerritory.name, fromTerritory: item.fromTerritory, toTerritory: item.toTerritory,
        requestedBy: personName(item.requestedByTc), reviewedBy: item.acceptedAt ? personName(item.recipientTc) : '—',
        status: item.status === 'COMPLETED' ? 'COMPLETED' : item.acceptedAt ? 'ACCEPTED_GPS_PENDING' : item.status,
        requestedAt: item.requestedAt, reviewedAt: item.acceptedAt || item.reviewedAt, completedAt: item.completedAt,
        reason: item.reason || '', reviewNote: item.reviewNote || '',
      };
    } else if (eventType === 'relocation') {
      const item = await prisma.agentRelocationRequest.findUnique({ where: { id }, include: {
        agent: { select: { id: true, agentId: true, name: true, phoneNumber: true } },
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } },
        reviewedBy: { select: { firstName: true, lastName: true, username: true } },
      } });
      if (!item) return res.status(404).json({ error: 'This relocation was not found.' });
      const areaIds = [item.toSectorId, item.toCellId, item.toVillageId].filter(Boolean);
      const areas = areaIds.length ? await prisma.territory.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true, type: true } }) : [];
      const areaById = new Map(areas.map((area) => [area.id, area]));
      const toPath = [item.toTerritory.name, item.toSectorId, item.toCellId, item.toVillageId].map((value) => areaById.get(value)?.name || value).filter(Boolean);
      if (item.toVenue) toPath.push(item.toVenue);
      event = {
        id: `relocation-${item.id}`, kind: 'RELOCATION', agentId: item.agent.id, agentName: item.agent.name,
        agentNumber: item.agent.agentId, phoneNumber: item.agent.phoneNumber, from: item.fromTerritory.name,
        to: toPath.join(' · '), fromTerritory: item.fromTerritory, toTerritory: item.toTerritory,
        destinationPath: toPath.join(' · '), requestedBy: personName(item.requestedByTc), reviewedBy: personName(item.reviewedBy),
        status: item.status, requestedAt: item.requestedAt, reviewedAt: item.reviewedAt, completedAt: item.reviewedAt,
        reason: item.reason || '', reviewNote: item.reviewNote || '', destinationVenue: item.toVenue || '',
      };
    } else if (eventType === 'venue') {
      const entry = await prisma.auditLog.findFirst({ where: { id, action: 'SAVE_TC_AGENT_LOCATION_DETAILS', resourceType: 'Agent' }, include: { user: { select: { firstName: true, lastName: true, username: true } } } });
      if (!entry) return res.status(404).json({ error: 'This venue assignment was not found.' });
      const details = entry.details || {};
      const from = details.from || {};
      const to = details.to || {};
      if (!isVenueAssignmentAudit(details)) {
        return res.status(404).json({ error: 'This record does not contain a venue change.' });
      }
      const areaIds = [from.territoryId, from.sectorId, from.cellId, from.villageId, to.territoryId, to.sectorId, to.cellId, to.villageId].filter(Boolean);
      const areas = areaIds.length ? await prisma.territory.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true } }) : [];
      const areaById = new Map(areas.map((area) => [area.id, area.name]));
      const path = (location) => [location?.territoryId, location?.sectorId, location?.cellId, location?.villageId].map((value) => areaById.get(value)).filter(Boolean);
      const agent = entry.resourceId ? await prisma.agent.findUnique({ where: { id: entry.resourceId }, select: { id: true, agentId: true, name: true, phoneNumber: true } }) : null;
      event = {
        id: `venue-${entry.id}`, kind: 'VENUE_ASSIGNMENT', changeType: 'VENUE_ASSIGNMENT', agentId: agent?.id || entry.resourceId,
        agentName: details.agentName || agent?.name || 'Agent', agentNumber: details.agentCode || agent?.agentId || '', phoneNumber: agent?.phoneNumber || '',
        from: [...path(from), ...(String(from.venue || '').trim() ? [String(from.venue).trim()] : [])].join(' · '),
        to: [...path(to), ...(String(to.venue || '').trim() ? [String(to.venue).trim()] : [])].join(' · '),
        requestedBy: personName(entry.user), reviewedBy: '—', status: 'COMPLETED', requestedAt: entry.createdAt,
        reviewedAt: null, completedAt: entry.createdAt, reason: 'Venue assignment recorded with the agent’s field location.',
        fromVenue: String(from.venue || '').trim(), destinationVenue: String(to.venue || '').trim(),
      };
    } else if (eventType === 'moola-transfer') {
      const item = await prisma.moolaAgentTransfer.findUnique({ where: { id }, include: {
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } }, recipientTc: { select: { firstName: true, lastName: true, username: true } },
      } });
      if (!item) return res.status(404).json({ error: 'This Moola Plus transfer was not found.' });
      event = {
        id: `moola-transfer-${item.id}`, kind: 'TRANSFER', network: 'MOOLA_PLUS', agentId: item.externalAgentId,
        agentName: item.agentName, agentNumber: item.loginName, phoneNumber: item.phoneNumber || '',
        from: item.fromTerritory?.name || 'Unrecorded district', to: item.toTerritory.name,
        requestedBy: personName(item.requestedByTc), reviewedBy: item.acceptedAt ? personName(item.recipientTc) : '—',
        status: item.status === 'COMPLETED' ? 'COMPLETED' : item.acceptedAt ? 'ACCEPTED_GPS_PENDING' : item.status,
        requestedAt: item.requestedAt, reviewedAt: item.acceptedAt || item.reviewedAt, completedAt: item.completedAt,
        reason: item.reason || '', reviewNote: item.reviewNote || '',
      };
    } else if (eventType === 'moola-relocation') {
      const item = await prisma.moolaRelocationRequest.findUnique({ where: { id }, include: {
        fromTerritory: { select: { id: true, name: true } }, toTerritory: { select: { id: true, name: true } },
        requestedByTc: { select: { firstName: true, lastName: true, username: true } }, reviewedBy: { select: { firstName: true, lastName: true, username: true } },
      } });
      if (!item) return res.status(404).json({ error: 'This Moola Plus relocation was not found.' });
      const movementAudit = await prisma.auditLog.findFirst({ where: { action: 'REQUEST_MOOLA_LOCATION_CHANGE', resourceType: 'MoolaRelocationRequest', resourceId: item.id }, select: { details: true } });
      const details = movementAudit?.details || {};
      const from = details.from || {};
      const to = details.to || {};
      const areaIds = [item.toSectorId, item.toCellId, item.toVillageId, from.sectorId, from.cellId, from.villageId].filter(Boolean);
      const areas = areaIds.length ? await prisma.territory.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true } }) : [];
      const areaById = new Map(areas.map((area) => [area.id, area.name]));
      const toPath = [item.toTerritory.name, item.toSectorId, item.toCellId, item.toVillageId].map((value) => areaById.get(value) || value).filter(Boolean);
      if (item.toVenue) toPath.push(item.toVenue);
      const fromPath = from.villageId
        ? [from.territoryId || item.fromTerritoryId, from.sectorId, from.cellId, from.villageId].map((value) => areaById.get(value) || value).filter(Boolean)
        : [item.fromTerritory.name];
      if (String(from.venue || '').trim()) fromPath.push(String(from.venue).trim());
      const venueOnly = from.villageId && from.villageId === to.villageId && from.sectorId === to.sectorId && from.cellId === to.cellId && String(from.venue || '').trim() !== String(to.venue || '').trim();
      event = {
        id: `moola-relocation-${item.id}`, kind: 'RELOCATION', network: 'MOOLA_PLUS', agentId: item.externalAgentId,
        agentName: item.agentName, agentNumber: item.loginName, phoneNumber: '', from: fromPath.join(' · '), to: toPath.join(' · '),
        destinationPath: toPath.join(' · '), requestedBy: personName(item.requestedByTc), reviewedBy: personName(item.reviewedBy),
        status: item.status, requestedAt: item.requestedAt, reviewedAt: item.reviewedAt, completedAt: item.reviewedAt,
        reason: item.reason || '', reviewNote: item.reviewNote || '', destinationVenue: item.toVenue || '',
        fromVenue: String(from.venue || '').trim(), changeType: venueOnly ? 'VENUE_ASSIGNMENT' : 'LOCATION_RELOCATION',
      };
    } else if (eventType === 'moola-admin' || eventType === 'moola-venue') {
      const action = eventType === 'moola-admin' ? 'ADMIN_RELOCATE_MOOLA_AGENT' : 'SAVE_TC_MOOLA_LOCATION_DETAILS';
      const entry = await prisma.auditLog.findFirst({ where: { id, action, resourceType: 'MoolaAgentLocation' }, include: { user: { select: { firstName: true, lastName: true, username: true } } } });
      if (!entry) return res.status(404).json({ error: 'This Moola Plus movement record was not found.' });
      const details = entry.details || {};
      const from = details.from || {};
      const to = details.to || {};
      const externalAgentId = String(details.externalAgentId || entry.resourceId || '');
      const agent = await prisma.moolaAgentLocation.findUnique({ where: { externalAgentId }, select: { agentName: true, loginName: true } });
      const areaIds = [details.fromTerritoryId, details.toTerritoryId, from.territoryId, from.sectorId, from.cellId, from.villageId, to.territoryId, to.sectorId, to.cellId, to.villageId].filter(Boolean);
      const areas = areaIds.length ? await prisma.territory.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true } }) : [];
      const areaById = new Map(areas.map((area) => [area.id, area.name]));
      const path = (location) => [location?.territoryId, location?.sectorId, location?.cellId, location?.villageId].map((value) => areaById.get(value)).filter(Boolean);
      const hasVenueChange = eventType === 'moola-venue' && isVenueAssignmentAudit(details);
      if (eventType === 'moola-venue' && !hasVenueChange) return res.status(404).json({ error: 'This record does not contain a venue change.' });
      const fromNames = eventType === 'moola-admin' ? [areaById.get(details.fromTerritoryId)].filter(Boolean) : path({ ...from, territoryId: from.territoryId || to.territoryId });
      const toNames = eventType === 'moola-admin' ? [areaById.get(details.toTerritoryId)].filter(Boolean) : path(to);
      if (eventType === 'moola-admin') {
        event = {
          id: `moola-admin-${entry.id}`, kind: 'ADMIN_RELOCATION', network: 'MOOLA_PLUS', agentId: externalAgentId,
          agentName: details.agentName || agent?.agentName || 'Moola Plus agent', agentNumber: agent?.loginName || externalAgentId,
          phoneNumber: '', from: fromNames.join(' · ') || '—', to: toNames.join(' · ') || '—', requestedBy: personName(entry.user),
          reviewedBy: personName(entry.user), status: 'COMPLETED', requestedAt: entry.createdAt, reviewedAt: entry.createdAt,
          completedAt: entry.createdAt, reason: details.reason || '',
        };
      } else {
        event = {
          id: `moola-venue-${entry.id}`, kind: 'VENUE_ASSIGNMENT', network: 'MOOLA_PLUS', agentId: externalAgentId,
          agentName: details.agentName || agent?.agentName || 'Moola Plus agent', agentNumber: details.loginName || agent?.loginName || externalAgentId,
          phoneNumber: '', from: [...fromNames, ...(String(from.venue || '').trim() ? [String(from.venue).trim()] : [])].join(' · '),
          to: [...toNames, ...(String(to.venue || '').trim() ? [String(to.venue).trim()] : [])].join(' · '),
          requestedBy: personName(entry.user), reviewedBy: '—', status: 'COMPLETED', requestedAt: entry.createdAt, reviewedAt: null,
          completedAt: entry.createdAt, reason: 'Venue assigned within the agent’s existing village.', fromVenue: String(from.venue || '').trim(), destinationVenue: String(to.venue || '').trim(),
        };
      }
    } else {
      const entry = await prisma.auditLog.findFirst({ where: { id, action: 'ADMIN_RELOCATE_AGENT', resourceType: 'Agent' }, include: { user: { select: { firstName: true, lastName: true, username: true } } } });
      if (!entry) return res.status(404).json({ error: 'This relocation was not found.' });
      const details = entry.details || {};
      const areaIds = [details.fromTerritoryId, details.fromSectorId, details.fromCellId, details.fromVillageId, details.toTerritoryId, details.toSectorId, details.toCellId, details.toVillageId].filter(Boolean);
      const areas = areaIds.length ? await prisma.territory.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true } }) : [];
      const areaById = new Map(areas.map((area) => [area.id, area.name]));
      const path = (prefix) => [details[`${prefix}TerritoryId`], details[`${prefix}SectorId`], details[`${prefix}CellId`], details[`${prefix}VillageId`]].map((value) => areaById.get(value)).filter(Boolean).join(' · ');
      const agent = entry.resourceId ? await prisma.agent.findUnique({ where: { id: entry.resourceId }, select: { id: true, agentId: true, name: true, phoneNumber: true } }) : null;
      event = {
        id: `admin-${entry.id}`, kind: 'ADMIN_RELOCATION', agentId: agent?.id || entry.resourceId,
        agentName: details.agentName || agent?.name || 'Agent', agentNumber: details.agentCode || agent?.agentId || '',
        phoneNumber: agent?.phoneNumber || '', from: path('from') || '—', to: [path('to'), details.toVenue].filter(Boolean).join(' · ') || '—',
        requestedBy: personName(entry.user), reviewedBy: personName(entry.user), status: 'COMPLETED',
        requestedAt: entry.createdAt, reviewedAt: entry.createdAt, completedAt: entry.createdAt,
        reason: details.reason || '', fromVenue: details.fromVenue || '', destinationVenue: details.toVenue || '',
      };
    }
    res.json({ event });
  } catch (error) {
    console.error('Movement detail load failed:', error.code || error.name);
    res.status(500).json({ error: 'Could not load this transfer or relocation.' });
  }
});

router.get('/coverage', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const { fromDate, toDate, territoryId } = req.query;
    const visitDate = dateFilter(fromDate, toDate);
    let territories;
    if (req.user.role === 'TC') {
      const assignments = await prisma.tcTerritoryAssignment.findMany({ where: { tcId: req.user.id, isActive: true }, select: { territoryId: true } });
      territories = await prisma.territory.findMany({ where: { id: { in: assignments.map(({ territoryId: id }) => id) }, ...(territoryId ? { id: territoryId } : {}) } });
    } else if (req.user.role === 'CHAMPION') {
      const agents = await prisma.agent.findMany({ where: { championId: req.user.id, sectorId: { not: null }, isDemo: false }, select: { sectorId: true }, distinct: ['sectorId'] });
      territories = await prisma.territory.findMany({ where: { id: { in: agents.map(({ sectorId }) => sectorId) }, type: 'SECTOR', ...(territoryId ? { id: territoryId } : {}) } });
    } else {
      territories = await prisma.territory.findMany({ where: { type: 'DISTRICT', ...(territoryId ? { id: territoryId } : {}) } });
    }

    const results = [];
    for (const territory of territories) {
      const agentWhere = req.user.role === 'CHAMPION'
        ? { sectorId: territory.id, championId: req.user.id, status: 'ACTIVE', isOnHold: false, isDemo: false }
        : { territoryId: territory.id, status: 'ACTIVE', isOnHold: false, isDemo: false };
      const visitWhere = req.user.role === 'CHAMPION'
        ? { countsForMetrics: true, visitStatus: { in: ['COMPLETED', 'FLAGGED'] }, agent: { sectorId: territory.id, championId: req.user.id }, ...(visitDate ? { visitDate } : {}) }
        : { countsForMetrics: true, visitStatus: { in: ['COMPLETED', 'FLAGGED'] }, territoryId: territory.id, ...(visitDate ? { visitDate } : {}) };
      const totalAgents = await prisma.agent.count({ where: agentWhere });
      const visits = await prisma.visit.findMany({ where: visitWhere, select: { agentId: true } });
      const uniqueAgentsVisited = new Set(visits.map(({ agentId }) => agentId)).size;
      results.push({ territoryId: territory.id, territoryName: territory.name, totalAgents, uniqueAgentsVisited, coveragePercentage: totalAgents ? `${(uniqueAgentsVisited / totalAgents * 100).toFixed(2)}%` : '0%' });
    }
    res.json(results);
  } catch (error) {
    console.error('Coverage report error:', error);
    res.status(500).json({ error: 'Could not load coverage report data.' });
  }
});

router.get('/export', authenticateToken, requireRole('ADMIN', 'MANAGER', 'TC', 'CHAMPION'), async (req, res) => {
  try {
    const where = { ...await visitScope(req.user) };
    const dateRange = dateFilter(req.query.fromDate, req.query.toDate);
    if (dateRange) where.visitDate = dateRange;
    if (['IREMBO', 'MOOLA_PLUS'].includes(String(req.query.network || '').toUpperCase())) where.network = String(req.query.network).toUpperCase();
    const visits = await prisma.visit.findMany({ where, include: { agent: true, tc: true, territory: true }, orderBy: { visitDate: 'desc' } });
    const rows = [['visitId', 'visitDate', 'tcUsername', 'agentId', 'agentName', 'territoryName', 'locationStatus', 'visitStatus', 'countsForMetrics', 'distanceMeters', 'checkInTime', 'checkOutTime']];
    for (const visit of visits) rows.push([
      visit.visitId, visit.visitDate?.toISOString(), visit.tc?.username, visit.agent?.agentId || visit.externalAgentCode, visit.agent?.name || visit.externalAgentName,
      visit.territory?.name, visit.locationStatus, visit.visitStatus, visit.countsForMetrics, visit.distanceMeters,
      visit.checkInTime?.toISOString(), visit.checkOutTime?.toISOString(),
    ]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ddin_visits_export.csv"');
    res.send(rows.map((row) => row.map(csvCell).join(',')).join('\r\n'));
  } catch (error) {
    console.error('Export error:', error);
    res.status(500).json({ error: 'Could not export visit data.' });
  }
});

router.getMoolaPlanningAgents = async (user, { includeInactive = false } = {}) => {
  const [registry, districtScope] = await Promise.all([fetchDdinAgentData(), allowedNetworkDistricts(user)]);
  const agents = await withMoolaFieldLocations(registry.agents, districtScope, true);
  return agents.filter((agent) => (includeInactive || agent.activityStatus === 'Active')
    && !agent.fieldLocation?.isOnHold && agent.pendingTransfer?.status !== 'ON_HOLD');
};

async function getLocalIremboPlanningAgents(user) {
  let assignmentScope = {};
  if (user.role === 'TC') {
    const assignments = await prisma.tcTerritoryAssignment.findMany({
      where: { tcId: user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } },
      select: { territoryId: true },
    });
    assignmentScope = { territoryId: { in: assignments.map(({ territoryId }) => territoryId) } };
  } else if (user.role === 'CHAMPION') {
    assignmentScope = { championId: user.id };
  }
  const agents = await prisma.agent.findMany({
    where: {
      status: 'ACTIVE', isOnHold: false, isDemo: false,
      territory: { is: { type: 'DISTRICT', isActive: true } },
      ...assignmentScope,
    },
    select: {
      id: true, agentId: true, name: true, phoneNumber: true, businessName: true, venue: true,
      territoryId: true, sectorId: true, cellId: true, villageId: true, locationVerified: true,
      territory: { select: { name: true, parent: { select: { name: true } } } },
      sector: { select: { name: true } }, cell: { select: { name: true } }, village: { select: { name: true } },
    },
  });
  return agents.map((agent) => ({
      id: agent.agentId || agent.id,
      agentId: agent.agentId,
      localAgentId: agent.id,
      localTerritoryId: agent.territoryId,
      localSectorId: agent.sectorId,
      localCellId: agent.cellId,
      localVillageId: agent.villageId,
      name: agent.name,
      phoneNumber: agent.phoneNumber || '',
      province: agent.territory.parent?.name || '',
      district: agent.territory.name,
      sector: agent.sector?.name || '',
      cell: agent.cell?.name || '',
      village: agent.village?.name || '',
      businessName: agent.businessName || '',
      activityStatus: 'Unknown',
      isOnHold: false,
      locationVerified: agent.locationVerified,
      fieldLocation: {
        territoryId: agent.territoryId,
        sectorId: agent.sectorId,
        cellId: agent.cellId,
        villageId: agent.villageId,
        venue: agent.venue || '',
        locationVerified: agent.locationVerified,
      },
    }));
}

router.getIremboPlanningAgents = async (user, { includeInactive = false, allowLocalFallback = false } = {}) => {
  let feed;
  try {
    feed = await fetchIremboActivityData();
  } catch (error) {
    if (!allowLocalFallback) throw error;
    // Only the admin follow-up inbox opts into this fallback. Other reports keep
    // using the same external roster as before so their territory totals do not shift.
    return getLocalIremboPlanningAgents(user);
  }
  const districts = await allowedNetworkDistricts(user);
  const enriched = await enrichIremboTerritories(feed.agents);
  return scopedMoolaAgents(enriched, districts).filter((agent) => (includeInactive || agent.activityStatus === 'Active') && !agent.isOnHold);
};
router.getIremboPlanningSource = () => IREMBO_ACTIVITY_FEED_URL ? 'ACTIVITY_FEED' : 'LOCAL_REGISTRY';

router.get('/audit-logs', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit || '50', 10)));
    const where = {};
    if (req.query.action) where.action = req.query.action;
    if (req.query.userId) where.userId = req.query.userId;
    if (req.query.resourceType) where.resourceType = req.query.resourceType;
    const search = String(req.query.search || '').trim();
    if (search) {
      where.OR = [
        { action: { contains: search, mode: 'insensitive' } },
        { resourceType: { contains: search, mode: 'insensitive' } },
        { resourceId: { contains: search, mode: 'insensitive' } },
        { user: { username: { contains: search, mode: 'insensitive' } } },
      ];
    }
    const range = dateFilter(req.query.fromDate, req.query.toDate);
    if (range) where.createdAt = range;
    const [data, total] = await Promise.all([
      prisma.auditLog.findMany({ where, skip: (page - 1) * limit, take: limit, include: { user: { select: { username: true } } }, orderBy: { createdAt: 'desc' } }),
      prisma.auditLog.count({ where }),
    ]);
    res.json({ data, meta: { total, page, limit, pages: Math.ceil(total / limit) } });
  } catch (error) {
    console.error('Audit logs error:', error);
    res.status(500).json({ error: 'Could not load audit logs.' });
  }
});

module.exports = router;
