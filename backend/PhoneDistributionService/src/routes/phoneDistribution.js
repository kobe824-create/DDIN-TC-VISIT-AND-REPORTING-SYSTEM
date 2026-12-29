const express = require('express');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const prisma = require('../utils/prisma');
const { authenticateToken, requirePhoneDistributionAccess, requireRole } = require('../middleware/auth');
const { addClient, publish } = require('../utils/events');
const { sendAccountSetupEmail } = require('../../../shared/onboarding-email');

const router = express.Router();
const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const phoneImageDir = path.resolve(process.env.PHONE_IMAGE_DIR || path.join(__dirname, '..', '..', 'uploads', 'phone-models'));
const LIVE_AGENT_UAT_NAME = 'Live Agent UAT';
const LIVE_AGENT_UAT_ID = '4';
const LIVE_AGENT_UAT_DEMO_EVENT_ID = 'moola-sale:1';
fs.mkdirSync(phoneImageDir, { recursive: true });
function agentAllocationLimit() {
  const configured = Number.parseInt(process.env.PHONE_AGENT_ALLOCATION_LIMIT || '3', 10);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 20 ? configured : 3;
}
function reportsServiceUrl() {
  return String(process.env.REPORTS_SERVICE_URL || 'http://reports-service:3004').replace(/\/$/, '');
}
async function fetchEligibleMoolaAgents(req, params = {}) {
  const url = new URL(`${reportsServiceUrl()}/api/v1/reports/moola-plus/phone-agents`);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  let response;
  try {
    response = await fetch(url, { headers: { Authorization: String(req.headers.authorization || '') }, signal: AbortSignal.timeout(10000) });
  } catch {
    throw httpError(503, 'Could not verify the Moola Plus roster right now. Try again shortly.');
  }
  if (!response.ok) {
    if (response.status === 403) throw httpError(403, 'The Moola Plus agent is outside your assigned territory.');
    throw httpError(502, 'Could not verify the Moola Plus agent against the current DDIN roster.');
  }
  return response.json();
}
function normalizeMoolaAgent(agent) {
  return {
    externalAgentId: String(agent.id),
    name: cleanText(agent.name, 200) || cleanText(agent.loginName, 200) || 'Moola Plus agent',
    loginName: cleanText(agent.loginName, 180) || cleanText(agent.id, 180),
    phoneNumber: cleanText(agent.phoneNumber, 60) || null,
    province: cleanText(agent.province, 120) || null,
    district: cleanText(agent.district, 120) || null,
    sector: cleanText(agent.sector, 120) || null,
    isOnHold: Boolean(agent.isOnHold),
    rosterUpdatedAt: new Date(),
  };
}
async function cacheMoolaAgent(client, agent) {
  const data = normalizeMoolaAgent(agent);
  return client.phoneMoolaAgent.upsert({
    where: { externalAgentId: data.externalAgentId },
    create: data,
    update: { name: data.name, loginName: data.loginName, phoneNumber: data.phoneNumber, province: data.province, district: data.district, sector: data.sector, isOnHold: data.isOnHold, rosterUpdatedAt: data.rosterUpdatedAt },
  });
}
const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, phoneImageDir),
    filename: (_req, file, callback) => {
      const extension = path.extname(file.originalname).toLowerCase();
      callback(null, `${crypto.randomUUID()}${extension}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    const allowed = new Set(['image/jpeg', 'image/png', 'image/webp']);
    const error = allowed.has(file.mimetype) ? null : Object.assign(new Error('Use a JPG, PNG or WebP image.'), { status: 400 });
    callback(error, allowed.has(file.mimetype));
  },
});

router.use(authenticateToken, requirePhoneDistributionAccess);

function cleanText(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeIdentifier(value) {
  return cleanText(value, 120).replace(/\s+/g, '').toUpperCase();
}

function isValidImei(value) {
  if (!/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < value.length; index += 1) {
    let digit = Number(value[index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function parseDate(value, fallback = null) {
  if (!value) return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function endOfDate(value) {
  const date = parseDate(value);
  if (!date) return null;
  date.setUTCHours(23, 59, 59, 999);
  return date;
}

function httpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

async function liveAgentUatSaleEventIds(client = prisma) {
  const demoNotifications = await client.phoneSaleNotification.findMany({
    where: { agentName: { equals: LIVE_AGENT_UAT_NAME, mode: 'insensitive' } },
    select: { saleId: true },
  });
  return [...new Set([
    LIVE_AGENT_UAT_DEMO_EVENT_ID,
    ...demoNotifications.map(({ saleId }) => `moola-sale:${saleId}`),
  ])];
}

function confirmedSaleWhere({ demoEventIds = [LIVE_AGENT_UAT_DEMO_EVENT_ID], phoneWhere = {} } = {}) {
  return {
    AND: [
      { externalEventId: { notIn: demoEventIds } },
      { OR: [{ sellerMoolaAgentId: null }, { sellerMoolaAgentId: { not: LIVE_AGENT_UAT_ID } }] },
      ...(Object.keys(phoneWhere).length ? [{ phone: { is: phoneWhere } }] : []),
    ],
  };
}

async function writeAudit(tx, { actorId = null, action, resourceType, resourceId = null, before, after, context }) {
  return tx.phoneAuditEvent.create({
    data: {
      actorId,
      action,
      resourceType,
      resourceId: resourceId ? String(resourceId) : null,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      ...(context !== undefined ? { context } : {}),
    },
  });
}

async function getDescendantTerritoryIds(client, rootId) {
  const visited = new Set([rootId]);
  let frontier = [rootId];
  while (frontier.length) {
    const children = await client.territory.findMany({ where: { parentId: { in: frontier }, isActive: true }, select: { id: true } });
    frontier = children.map((item) => item.id).filter((id) => !visited.has(id));
    frontier.forEach((id) => visited.add(id));
  }
  return [...visited];
}

async function isTerritoryWithinAssignments(client, territoryId, assignedIds) {
  let current = await client.territory.findUnique({ where: { id: territoryId }, select: { id: true, parentId: true } });
  for (let depth = 0; current && depth < 10; depth += 1) {
    if (assignedIds.has(current.id)) return true;
    current = current.parentId ? await client.territory.findUnique({ where: { id: current.parentId }, select: { id: true, parentId: true } }) : null;
  }
  return false;
}

async function getAgentScope(req, client = prisma) {
  if (req.user.role === 'ADMIN') return {};
  if (req.user.role === 'TC') {
    const assignedIds = req.phoneTerritoryIds || [];
    const descendants = new Set(assignedIds);
    for (const rootId of assignedIds) {
      (await getDescendantTerritoryIds(client, rootId)).forEach((id) => descendants.add(id));
    }
    const territoryIds = [...descendants];
    return { OR: [
      { territoryId: { in: territoryIds } },
      { sectorId: { in: territoryIds } },
      { cellId: { in: territoryIds } },
      { villageId: { in: territoryIds } },
    ] };
  }
  const assignment = req.phoneChampionAssignment;
  if (!assignment) throw httpError(403, 'This Champion has no active phone distribution assignment.');
  const descendants = await getDescendantTerritoryIds(client, assignment.territory.id);
  return { OR: [
    { territoryId: { in: descendants } },
    { sectorId: { in: descendants } },
    { cellId: { in: descendants } },
    { villageId: { in: descendants } },
  ] };
}

async function getMoolaAgentScope(req, client = prisma) {
  if (req.user.role === 'ADMIN') return {};
  if (req.user.role === 'TC') {
    const districts = await client.tcTerritoryAssignment.findMany({
      where: { tcId: req.user.id, isActive: true, territory: { is: { type: 'DISTRICT', isActive: true } } },
      select: { territory: { select: { name: true } } },
    });
    const names = districts.map(({ territory }) => territory.name);
    return names.length ? { district: { in: names, mode: 'insensitive' } } : { externalAgentId: { in: [] } };
  }
  const assignment = req.phoneChampionAssignment;
  if (!assignment) throw httpError(403, 'This Champion has no active phone distribution assignment.');
  const territory = await client.territory.findUnique({ where: { id: assignment.territory.id }, select: { name: true, parent: { select: { name: true } } } });
  if (!territory) return { externalAgentId: { in: [] } };
  return { AND: [
    { sector: { equals: territory.name, mode: 'insensitive' } },
    ...(territory.parent?.name ? [{ district: { equals: territory.parent.name, mode: 'insensitive' } }] : []),
  ] };
}

async function canAccessAgent(req, agent, client = prisma) {
  if (req.user.role === 'ADMIN') return true;
  const scope = await getAgentScope(req, client);
  const match = await client.agent.findFirst({ where: { id: agent.id, ...scope }, select: { id: true } });
  return Boolean(match);
}

async function inventoryWhere(req, client = prisma) {
  if (req.user.role === 'ADMIN') return {};
  const scope = await getAgentScope(req, client);
  const moolaScope = await getMoolaAgentScope(req, client);
  return { OR: [{ holderUserId: req.user.id }, { holderAgent: { is: scope } }, { holderMoolaAgent: { is: moolaScope } }] };
}

function agentSelect() {
  return {
    id: true,
    agentId: true,
    name: true,
    phoneNumber: true,
    businessName: true,
    territory: { select: { id: true, name: true } },
    sector: { select: { id: true, name: true } },
    champion: { select: { id: true, firstName: true, lastName: true } },
  };
}

router.get('/events', wrap(async (req, res) => {
  res.status(200);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.();
  res.write(`event: ready\ndata: ${JSON.stringify({ userId: req.user.id })}\n\n`);
  const removeClient = addClient(req.user.id, res);
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25000);
  req.on('close', () => { clearInterval(heartbeat); removeClient(); });
}));

router.get('/dashboard', wrap(async (req, res) => {
  const where = await inventoryWhere(req);
  const fromDate = parseDate(req.query.fromDate);
  const toDate = endOfDate(req.query.toDate);
  if (req.query.fromDate && !fromDate) throw httpError(400, 'fromDate must be a valid date.');
  if (req.query.toDate && !toDate) throw httpError(400, 'toDate must be a valid date.');
  if (fromDate || toDate) where.receivedAt = { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) };
  if (req.query.modelId) where.modelId = cleanText(req.query.modelId, 80);
  const [total, byStatus, pendingTransfers, rejectedTransfers, models] = await Promise.all([
    prisma.phone.count({ where }),
    prisma.phone.groupBy({ by: ['status'], where, _count: { _all: true } }),
    prisma.phoneTransfer.count({ where: req.user.role === 'ADMIN' ? { status: 'PENDING' } : { status: 'PENDING', OR: [{ recipientUserId: req.user.id }, { requestedById: req.user.id }] } }),
    prisma.phoneTransfer.count({ where: req.user.role === 'ADMIN' ? { status: 'REJECTED' } : { status: 'REJECTED', OR: [{ recipientUserId: req.user.id }, { requestedById: req.user.id }] } }),
    prisma.phone.groupBy({ by: ['modelId'], where, _count: { _all: true } }),
  ]);
  const statusCounts = Object.fromEntries(byStatus.map((row) => [row.status, row._count._all]));
  const demoEventIds = req.user.role === 'ADMIN' ? await liveAgentUatSaleEventIds() : [LIVE_AGENT_UAT_DEMO_EVENT_ID];
  const confirmedSales = req.user.role === 'ADMIN'
    ? await prisma.phoneSaleEvent.count({ where: confirmedSaleWhere({ demoEventIds, phoneWhere: where }) })
    : (statusCounts.SOLD || 0);
  const modelIds = models.map((row) => row.modelId);
  const modelRows = modelIds.length ? await prisma.phoneModel.findMany({ where: { id: { in: modelIds } }, select: { id: true, brand: true, name: true } }) : [];
  const modelNames = new Map(modelRows.map((model) => [model.id, `${model.brand} ${model.name}`]));
  const counts = {
    totalReceived: total,
    organizationStock: statusCounts.AVAILABLE || 0,
    assignedToPeople: statusCounts.ASSIGNED || 0,
    sold: confirmedSales,
    returned: statusCounts.RETURNED || 0,
    damaged: statusCounts.DAMAGED || 0,
    lost: statusCounts.LOST || 0,
    underInvestigation: statusCounts.UNDER_INVESTIGATION || 0,
    pendingTransfers,
    rejectedTransfers,
  };
  let byHolder = { tcs: [], champions: [], agents: [] };
  if (req.user.role === 'ADMIN') {
    const [tcPhones, championPhones, agentPhones, userGroups, agentGroups, moolaAgentGroups] = await Promise.all([
      prisma.phone.count({ where: { status: 'ASSIGNED', holderUser: { is: { role: 'TC' } } } }),
      prisma.phone.count({ where: { status: 'ASSIGNED', holderUser: { is: { role: 'PHONE_CHAMPION' } } } }),
      prisma.phone.count({ where: { status: 'ASSIGNED', OR: [{ holderAgentId: { not: null } }, { holderMoolaAgentId: { not: null } }] } }),
      prisma.phone.groupBy({ by: ['holderUserId'], where: { status: 'ASSIGNED', holderUserId: { not: null } }, _count: { _all: true } }),
      prisma.phone.groupBy({ by: ['holderAgentId'], where: { status: 'ASSIGNED', holderAgentId: { not: null } }, _count: { _all: true } }),
      prisma.phone.groupBy({ by: ['holderMoolaAgentId'], where: { status: 'ASSIGNED', holderMoolaAgentId: { not: null } }, _count: { _all: true } }),
    ]);
    Object.assign(counts, { assignedToTcs: tcPhones, assignedToChampions: championPhones, assignedToAgents: agentPhones });
    const userIds = userGroups.map((row) => row.holderUserId);
    const agentIds = agentGroups.map((row) => row.holderAgentId);
    const moolaAgentIds = moolaAgentGroups.map((row) => row.holderMoolaAgentId);
    const [users, agents, moolaAgents] = await Promise.all([
      userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, role: true, firstName: true, lastName: true } }) : [],
      agentIds.length ? prisma.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, agentId: true, name: true } }) : [],
      moolaAgentIds.length ? prisma.phoneMoolaAgent.findMany({ where: { externalAgentId: { in: moolaAgentIds } }, select: { externalAgentId: true, loginName: true, name: true } }) : [],
    ]);
    const usersById = new Map(users.map((user) => [user.id, user]));
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const moolaAgentsById = new Map(moolaAgents.map((agent) => [agent.externalAgentId, agent]));
    byHolder = {
      tcs: userGroups.filter((row) => usersById.get(row.holderUserId)?.role === 'TC').map((row) => ({ ...usersById.get(row.holderUserId), phones: row._count._all })),
      champions: userGroups.filter((row) => usersById.get(row.holderUserId)?.role === 'PHONE_CHAMPION').map((row) => ({ ...usersById.get(row.holderUserId), phones: row._count._all })),
      agents: [
        ...moolaAgentGroups.map((row) => ({ id: row.holderMoolaAgentId, agentId: moolaAgentsById.get(row.holderMoolaAgentId)?.loginName, name: moolaAgentsById.get(row.holderMoolaAgentId)?.name, network: 'MOOLA_PLUS', phones: row._count._all })),
        ...agentGroups.map((row) => ({ ...agentsById.get(row.holderAgentId), network: 'IREMBO', phones: row._count._all })),
      ],
    };
  }
  res.json({ counts, byModel: models.map((row) => ({ modelId: row.modelId, model: modelNames.get(row.modelId) || 'Unknown model', phones: row._count._all })), byHolder });
}));

router.get('/dashboard/details/:metric', requireRole('ADMIN'), wrap(async (req, res) => {
  const metric = cleanText(req.params.metric, 50);
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 50) : 15;
  const fromDate = parseDate(req.query.fromDate);
  const toDate = endOfDate(req.query.toDate);
  if (req.query.fromDate && !fromDate) throw httpError(400, 'fromDate must be a valid date.');
  if (req.query.toDate && !toDate) throw httpError(400, 'toDate must be a valid date.');
  const phoneWhere = {
    ...(req.query.modelId ? { modelId: cleanText(req.query.modelId, 80) } : {}),
    ...(fromDate || toDate ? { receivedAt: { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) } } : {}),
  };
  const phoneInclude = {
    model: { select: { brand: true, name: true } },
    holderUser: { select: { id: true, role: true, firstName: true, lastName: true, username: true } },
    holderAgent: { select: { id: true, agentId: true, name: true } },
    holderMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true } },
  };
  const phoneRows = async (where, label) => {
    const fullWhere = { AND: [phoneWhere, where] };
    const [total, phones] = await Promise.all([
      prisma.phone.count({ where: fullWhere }),
      prisma.phone.findMany({ where: fullWhere, include: phoneInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * limit, take: limit }),
    ]);
    return {
      label, total, page, limit, pages: Math.ceil(total / limit),
      data: phones.map((phone) => ({
        id: phone.id,
        kind: 'phone',
        status: phone.status,
        model: phone.model,
        imei: phone.imei,
        imei2: phone.imei2,
        serialNumber: phone.serialNumber,
        holder: phone.holderUser
          ? { id: phone.holderUser.id, role: phone.holderUser.role, name: `${phone.holderUser.firstName} ${phone.holderUser.lastName}`.trim() }
          : phone.holderAgent
            ? { id: phone.holderAgent.id, role: 'IREMBO_AGENT', name: phone.holderAgent.name, code: phone.holderAgent.agentId }
            : phone.holderMoolaAgent
              ? { id: phone.holderMoolaAgent.externalAgentId, role: 'MOOLA_PLUS_AGENT', name: phone.holderMoolaAgent.name, code: phone.holderMoolaAgent.loginName }
              : null,
        receivedAt: phone.receivedAt,
        updatedAt: phone.updatedAt,
      })),
    };
  };

  const phoneMetrics = {
    received: ['Phones received', {}],
    organizationStock: ['Organization stock', { status: 'AVAILABLE' }],
    assignedToTcs: ['Phones with TCs', { status: 'ASSIGNED', holderUser: { is: { role: 'TC' } } }],
    assignedToChampions: ['Phones with Champions', { status: 'ASSIGNED', holderUser: { is: { role: 'PHONE_CHAMPION' } } }],
    assignedToAgents: ['Phones with Agents', { status: 'ASSIGNED', OR: [{ holderAgentId: { not: null } }, { holderMoolaAgentId: { not: null } }] }],
    returned: ['Returned phones', { status: 'RETURNED' }],
    damagedLost: ['Damaged or lost phones', { status: { in: ['DAMAGED', 'LOST'] } }],
  };
  if (phoneMetrics[metric]) return res.json(await phoneRows(phoneMetrics[metric][1], phoneMetrics[metric][0]));

  if (metric === 'sold') {
    const demoEventIds = await liveAgentUatSaleEventIds();
    const where = confirmedSaleWhere({ demoEventIds, phoneWhere });
    const include = {
      phone: { include: { model: { select: { brand: true, name: true } }, movements: {
        orderBy: { createdAt: 'asc' },
        include: {
          fromUser: { select: { firstName: true, lastName: true, role: true } },
          toUser: { select: { firstName: true, lastName: true, role: true } },
          fromAgent: { select: { name: true } },
          toAgent: { select: { name: true } },
          fromMoolaAgent: { select: { name: true } },
          toMoolaAgent: { select: { name: true } },
        },
      } } },
      sellerUser: { select: { id: true, firstName: true, lastName: true, username: true, role: true } },
      sellerAgent: { select: { id: true, name: true, agentId: true } },
      sellerMoolaAgent: { select: { externalAgentId: true, name: true, loginName: true } },
    };
    const [total, events] = await Promise.all([
      prisma.phoneSaleEvent.count({ where }),
      prisma.phoneSaleEvent.findMany({ where, include, orderBy: [{ soldAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
    ]);
    const saleIds = [...new Set(events.map((event) => event.saleReference).filter(Boolean))];
    const notifications = saleIds.length ? await prisma.phoneSaleNotification.findMany({
      where: {
        saleId: { in: saleIds },
        status: { in: ['PROCESSED', 'DUPLICATE'] },
        NOT: { agentName: { equals: LIVE_AGENT_UAT_NAME, mode: 'insensitive' } },
      },
      orderBy: [{ receivedAt: 'desc' }, { attempt: 'desc' }],
      select: { saleId: true, agentId: true, agentName: true, agentCode: true, customerFirstName: true, customerLastName: true, customerMsisdn: true, deviceName: true, onboardDate: true, downPayment: true, loanAmount: true, storeName: true },
    }) : [];
    const notificationBySaleId = new Map();
    for (const notification of notifications) if (!notificationBySaleId.has(notification.saleId)) notificationBySaleId.set(notification.saleId, notification);
    const data = events.map((event) => {
      const notification = notificationBySaleId.get(event.saleReference);
      const raw = event.rawPayload && typeof event.rawPayload === 'object' ? event.rawPayload : {};
      const customer = notification || raw.customer || {};
      const customerName = notification
        ? [notification.customerFirstName, notification.customerLastName].filter(Boolean).join(' ')
        : [customer.firstName, customer.lastName].filter(Boolean).join(' ');
      const seller = event.sellerUser
        ? { id: event.sellerUser.id, role: event.sellerUser.role, name: `${event.sellerUser.firstName} ${event.sellerUser.lastName}`.trim(), username: event.sellerUser.username }
        : event.sellerAgent
          ? { id: event.sellerAgent.id, role: 'IREMBO_AGENT', name: event.sellerAgent.name, code: event.sellerAgent.agentId }
          : event.sellerMoolaAgent
            ? { id: event.sellerMoolaAgent.externalAgentId, role: 'MOOLA_PLUS_AGENT', name: event.sellerMoolaAgent.name, code: event.sellerMoolaAgent.loginName }
            : null;
      return {
        id: event.id,
        kind: 'sale',
        phoneId: event.phoneId,
        saleId: event.saleReference,
        soldAt: event.soldAt,
        seller,
        customer: { name: customerName || 'Customer name not provided', msisdn: notification?.customerMsisdn || customer.msisdn || null },
        downPayment: notification?.downPayment ?? raw.sale?.downPayment ?? null,
        loanAmount: notification?.loanAmount ?? raw.sale?.loanAmount ?? null,
        storeName: notification?.storeName || raw.sale?.storeName || null,
        phone: {
          status: event.phone.status,
          model: event.phone.model,
          imei: event.phone.imei,
          imei2: event.phone.imei2,
          serialNumber: event.phone.serialNumber,
        },
        movements: event.phone.movements.map((movement) => {
          const from = movement.fromUser
            ? `${movement.fromUser.firstName} ${movement.fromUser.lastName}`.trim()
            : movement.fromAgent?.name || movement.fromMoolaAgent?.name;
          const to = movement.toUser
            ? `${movement.toUser.firstName} ${movement.toUser.lastName}`.trim()
            : movement.toAgent?.name || movement.toMoolaAgent?.name;
          return { id: movement.id, action: movement.action, createdAt: movement.createdAt, from: from || null, to: to || null, notes: movement.notes, status: movement.newStatus };
        }),
      };
    });
    return res.json({ label: 'Confirmed phone sales', total, page, limit, pages: Math.ceil(total / limit), data });
  }

  if (metric === 'pendingTransfers' || metric === 'rejectedTransfers') {
    const status = metric === 'pendingTransfers' ? 'PENDING' : 'REJECTED';
    const where = { status, ...(fromDate || toDate ? { requestedAt: { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) } } : {}) };
    const include = {
      senderUser: { select: { firstName: true, lastName: true, role: true } },
      recipientUser: { select: { firstName: true, lastName: true, role: true } },
      recipientAgent: { select: { name: true, agentId: true } },
      recipientMoolaAgent: { select: { name: true, loginName: true } },
      items: { include: { phone: { include: { model: { select: { brand: true, name: true } } } } } },
    };
    const [total, transfers] = await Promise.all([
      prisma.phoneTransfer.count({ where }),
      prisma.phoneTransfer.findMany({ where, include, orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * limit, take: limit }),
    ]);
    return res.json({ label: metric === 'pendingTransfers' ? 'Pending transfers' : 'Rejected transfers', total, page, limit, pages: Math.ceil(total / limit), data: transfers.map((transfer) => ({
      id: transfer.id,
      kind: 'transfer',
      status: transfer.status,
      requestedAt: transfer.requestedAt,
      sender: transfer.senderUser ? `${transfer.senderUser.firstName} ${transfer.senderUser.lastName}`.trim() : '—',
      recipient: transfer.recipientUser ? `${transfer.recipientUser.firstName} ${transfer.recipientUser.lastName}`.trim() : transfer.recipientMoolaAgent?.name || transfer.recipientAgent?.name || '—',
      note: transfer.reviewNote || transfer.reason || null,
      phones: transfer.items.map(({ phone }) => ({ model: phone.model, imei: phone.imei, serialNumber: phone.serialNumber })),
    })) });
  }

  throw httpError(400, 'Choose a valid dashboard detail.');
}));

router.get('/dashboard/tc-stock', requireRole('ADMIN'), wrap(async (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const safePage = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 20;
  const search = cleanText(req.query.search, 120);
  const where = { role: 'TC' };
  if (search) where.OR = [
    { firstName: { contains: search, mode: 'insensitive' } },
    { lastName: { contains: search, mode: 'insensitive' } },
    { username: { contains: search, mode: 'insensitive' } },
    { email: { contains: search, mode: 'insensitive' } },
  ];

  const total = await prisma.user.count({ where });
  const pages = Math.ceil(total / limit);
  const page = Math.min(safePage, Math.max(pages, 1));
  const tcs = await prisma.user.findMany({
    where,
    skip: (page - 1) * limit,
    take: limit,
    orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }, { id: 'asc' }],
    select: { id: true, firstName: true, lastName: true, username: true, isActive: true },
  });
  if (!tcs.length) return res.json({ data: [], total, page, limit, pages });

  const tcIds = tcs.map((tc) => tc.id);
  const [territoryAssignments, championAssignments] = await Promise.all([
    prisma.tcTerritoryAssignment.findMany({
      where: { tcId: { in: tcIds }, isActive: true },
      select: { tcId: true, territory: { select: { name: true } } },
      orderBy: { assignedAt: 'asc' },
    }),
    prisma.phoneChampionAssignment.findMany({
      where: { tcId: { in: tcIds } },
      select: { tcId: true, championId: true, isActive: true, createdAt: true, endedAt: true },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const assignmentHistoryByChampion = new Map();
  const activeTcByChampion = new Map();
  for (const assignment of championAssignments) {
    if (!assignmentHistoryByChampion.has(assignment.championId)) assignmentHistoryByChampion.set(assignment.championId, []);
    assignmentHistoryByChampion.get(assignment.championId).push(assignment);
    if (assignment.isActive) {
      const previous = activeTcByChampion.get(assignment.championId);
      if (!previous || previous.createdAt < assignment.createdAt) activeTcByChampion.set(assignment.championId, assignment);
    }
  }
  const championIds = [...assignmentHistoryByChampion.keys()];
  const trackedUserIds = [...new Set([...tcIds, ...championIds])];
  const [holderCounts, transfers] = await Promise.all([
    prisma.phone.groupBy({
      by: ['holderUserId'],
      where: { status: 'ASSIGNED', holderUserId: { in: trackedUserIds } },
      _count: { _all: true },
    }),
    prisma.phoneTransfer.findMany({
      where: { status: 'ACCEPTED', senderUserId: { in: trackedUserIds } },
      select: {
        senderUserId: true,
        recipientUserId: true,
        recipientUser: { select: { role: true } },
        recipientAgentId: true,
        recipientMoolaAgentId: true,
        requestedAt: true,
        items: { select: { phoneId: true } },
      },
      orderBy: { requestedAt: 'asc' },
    }),
  ]);

  const phonesByUser = new Map(holderCounts.map((row) => [row.holderUserId, row._count._all]));
  const tcById = new Map(tcs.map((tc) => [tc.id, tc]));
  const assignmentAt = (championId, date) => {
    const matches = (assignmentHistoryByChampion.get(championId) || []).filter((assignment) =>
      assignment.createdAt <= date && (!assignment.endedAt || assignment.endedAt >= date));
    return matches.at(-1) || null;
  };
  const handoffs = new Map(tcIds.map((id) => [id, { toChampions: 0, toTcs: 0, toAgents: 0 }]));
  const agentHandoffsByPhone = new Map();
  const agentIds = new Set();
  const recordTcHandoff = (senderId, kind, count, at) => {
    const tcId = tcById.has(senderId) ? senderId : assignmentAt(senderId, at)?.tcId;
    if (!tcId || !handoffs.has(tcId)) return;
    handoffs.get(tcId)[kind] += count;
  };
  for (const transfer of transfers) {
    const itemCount = transfer.items.length;
    if (transfer.recipientMoolaAgentId || transfer.recipientAgentId) {
      recordTcHandoff(transfer.senderUserId, 'toAgents', itemCount, transfer.requestedAt);
      if (transfer.recipientMoolaAgentId) agentIds.add(transfer.recipientMoolaAgentId);
      for (const item of transfer.items) {
        const candidates = agentHandoffsByPhone.get(item.phoneId) || [];
        candidates.push({ sellerId: transfer.recipientMoolaAgentId, senderId: transfer.senderUserId, requestedAt: transfer.requestedAt });
        agentHandoffsByPhone.set(item.phoneId, candidates);
      }
    } else if (transfer.recipientUserId && transfer.recipientUser?.role === 'TC') {
      recordTcHandoff(transfer.senderUserId, 'toTcs', itemCount, transfer.requestedAt);
    } else if (transfer.recipientUserId && ['PHONE_CHAMPION', 'CHAMPION'].includes(transfer.recipientUser?.role)) {
      recordTcHandoff(transfer.senderUserId, 'toChampions', itemCount, transfer.requestedAt);
    }
  }

  const transferredPhoneIds = [...agentHandoffsByPhone.keys()];
  const salesWhere = [];
  if (trackedUserIds.length) salesWhere.push({ sellerUserId: { in: trackedUserIds } });
  if (agentIds.size && transferredPhoneIds.length) salesWhere.push({ sellerMoolaAgentId: { in: [...agentIds] }, phoneId: { in: transferredPhoneIds } });
  const demoSaleEventIds = new Set(await liveAgentUatSaleEventIds());
  const saleEvents = salesWhere.length ? await prisma.phoneSaleEvent.findMany({
    where: { OR: salesWhere },
    select: { externalEventId: true, phoneId: true, sellerUserId: true, sellerMoolaAgentId: true, soldAt: true },
  }) : [];
  const sales = new Map(tcIds.map((id) => [id, { byTc: 0, byChampions: 0, byAgents: 0 }]));
  for (const sale of saleEvents) {
    if (sale.sellerMoolaAgentId === LIVE_AGENT_UAT_ID || demoSaleEventIds.has(sale.externalEventId)) continue;
    if (sale.sellerUserId && tcById.has(sale.sellerUserId)) {
      sales.get(sale.sellerUserId).byTc += 1;
      continue;
    }
    if (sale.sellerUserId && assignmentHistoryByChampion.has(sale.sellerUserId)) {
      const assignment = assignmentAt(sale.sellerUserId, sale.soldAt);
      if (assignment && sales.has(assignment.tcId)) sales.get(assignment.tcId).byChampions += 1;
      continue;
    }
    if (sale.sellerMoolaAgentId) {
      const candidate = (agentHandoffsByPhone.get(sale.phoneId) || [])
        .filter((handoff) => handoff.sellerId === sale.sellerMoolaAgentId && handoff.requestedAt <= sale.soldAt)
        .sort((left, right) => right.requestedAt - left.requestedAt)[0];
      if (!candidate) continue;
      const tcId = tcById.has(candidate.senderId) ? candidate.senderId : assignmentAt(candidate.senderId, candidate.requestedAt)?.tcId;
      if (tcId && sales.has(tcId)) sales.get(tcId).byAgents += 1;
    }
  }

  const territoryNames = new Map();
  for (const assignment of territoryAssignments) {
    const names = territoryNames.get(assignment.tcId) || [];
    if (!names.includes(assignment.territory.name)) names.push(assignment.territory.name);
    territoryNames.set(assignment.tcId, names);
  }
  const championStockByTc = new Map(tcIds.map((id) => [id, 0]));
  for (const [championId, assignment] of activeTcByChampion) {
    if (championStockByTc.has(assignment.tcId)) championStockByTc.set(assignment.tcId, championStockByTc.get(assignment.tcId) + (phonesByUser.get(championId) || 0));
  }

  res.json({
    data: tcs.map((tc) => {
      const handoff = handoffs.get(tc.id);
      const sale = sales.get(tc.id);
      return {
        ...tc,
        name: `${tc.firstName} ${tc.lastName}`.trim(),
        districts: territoryNames.get(tc.id) || [],
        currentStock: phonesByUser.get(tc.id) || 0,
        championStock: championStockByTc.get(tc.id) || 0,
        handoffs: { ...handoff, total: handoff.toChampions + handoff.toTcs + handoff.toAgents },
        sales: { ...sale, total: sale.byTc + sale.byChampions + sale.byAgents },
      };
    }),
    total,
    page,
    limit,
    pages,
  });
}));

router.get('/models', wrap(async (req, res) => {
  const models = await prisma.phoneModel.findMany({
    where: req.user.role === 'ADMIN' ? {} : { isActive: true },
    orderBy: [{ brand: 'asc' }, { name: 'asc' }],
    include: { _count: { select: { phones: true } } },
  });
  res.json({ data: models });
}));

router.get('/territories', requireRole('ADMIN', 'TC'), wrap(async (req, res) => {
  let tcId = req.user.id;
  if (req.user.role === 'ADMIN' && req.query.tcId) tcId = cleanText(req.query.tcId, 80);
  if (req.user.role === 'ADMIN' && tcId !== req.user.id) {
    const tc = await prisma.user.findFirst({ where: { id: tcId, role: 'TC', isActive: true }, select: { id: true } });
    if (!tc) throw httpError(400, 'Choose an active TC.');
  }
  const [assignments, activeTerritories] = await Promise.all([
    prisma.tcTerritoryAssignment.findMany({
      where: { tcId, isActive: true, territory: { is: { isActive: true } } },
      select: { territoryId: true },
      orderBy: { assignedAt: 'asc' },
    }),
    prisma.territory.findMany({ where: { isActive: true }, select: { id: true, name: true, type: true, code: true, parentId: true } }),
  ]);
  const assignedIds = new Set(assignments.map((item) => item.territoryId));
  const territoryById = new Map(activeTerritories.map((territory) => [territory.id, territory]));
  const withinAssignment = (territoryId) => {
    let current = territoryById.get(territoryId);
    for (let depth = 0; current && depth < 10; depth += 1) {
      if (assignedIds.has(current.id)) return true;
      current = current.parentId ? territoryById.get(current.parentId) : null;
    }
    return false;
  };
  const parentId = cleanText(req.query.parentId, 80);
  if (parentId) {
    const district = territoryById.get(parentId);
    if (!district || district.type !== 'DISTRICT') throw httpError(400, 'Choose an active district.');
    const sectors = activeTerritories.filter((territory) => territory.type === 'SECTOR' && territory.parentId === district.id && withinAssignment(territory.id));
    return res.json({ data: sectors.map(({ parentId: _parentId, ...territory }) => ({ ...territory, districtId: district.id, districtName: district.name })) });
  }
  const districts = activeTerritories.filter((territory) => territory.type === 'DISTRICT' && activeTerritories.some((child) => child.type === 'SECTOR' && child.parentId === territory.id && withinAssignment(child.id)));
  res.json({ data: districts.map(({ parentId: _parentId, ...territory }) => territory) });
}));

router.post('/models', requireRole('ADMIN'), wrap(async (req, res) => {
  const brand = cleanText(req.body.brand, 100);
  const name = cleanText(req.body.name, 160);
  if (!brand || !name) throw httpError(400, 'Brand and model name are required.');
  const description = cleanText(req.body.description, 1000) || null;
  const imageUrl = cleanText(req.body.imageUrl, 500) || null;
  if (imageUrl && !imageUrl.startsWith('/') && !/^https:\/\//i.test(imageUrl)) throw httpError(400, 'Image URL must use HTTPS or be an uploaded image path.');
  const model = await prisma.phoneModel.create({ data: { brand, name, description, imageUrl, createdById: req.user.id } });
  await writeAudit(prisma, { actorId: req.user.id, action: 'PHONE_MODEL_CREATED', resourceType: 'PhoneModel', resourceId: model.id, after: model });
  res.status(201).json(model);
}));

router.patch('/models/:id', requireRole('ADMIN'), wrap(async (req, res) => {
  const before = await prisma.phoneModel.findUnique({ where: { id: req.params.id } });
  if (!before) throw httpError(404, 'Phone model not found.');
  const data = {};
  for (const field of ['brand', 'name', 'description', 'imageUrl']) {
    if (Object.hasOwn(req.body, field)) data[field] = field === 'description' || field === 'imageUrl' ? cleanText(req.body[field], field === 'description' ? 1000 : 500) || null : cleanText(req.body[field], field === 'brand' ? 100 : 160);
  }
  if (Object.hasOwn(req.body, 'isActive')) data.isActive = Boolean(req.body.isActive);
  if (data.imageUrl && !data.imageUrl.startsWith('/') && !/^https:\/\//i.test(data.imageUrl)) throw httpError(400, 'Image URL must use HTTPS or be an uploaded image path.');
  const model = await prisma.phoneModel.update({ where: { id: before.id }, data });
  await writeAudit(prisma, { actorId: req.user.id, action: 'PHONE_MODEL_UPDATED', resourceType: 'PhoneModel', resourceId: model.id, before, after: model });
  res.json(model);
}));

router.post('/models/:id/image', requireRole('ADMIN'), imageUpload.single('image'), wrap(async (req, res) => {
  if (!req.file) throw httpError(400, 'Choose a JPG, PNG or WebP image.');
  const before = await prisma.phoneModel.findUnique({ where: { id: req.params.id } });
  if (!before) {
    fs.unlinkSync(req.file.path);
    throw httpError(404, 'Phone model not found.');
  }
  const imagePath = `/api/v1/phone-distribution/images/${path.basename(req.file.filename)}`;
  const model = await prisma.phoneModel.update({ where: { id: before.id }, data: { imagePath } });
  await writeAudit(prisma, { actorId: req.user.id, action: 'PHONE_MODEL_IMAGE_UPLOADED', resourceType: 'PhoneModel', resourceId: model.id, before, after: model });
  res.status(201).json({ imagePath, model });
}));

router.post('/receipts', requireRole('ADMIN'), wrap(async (req, res) => {
  const supplier = cleanText(req.body.supplier, 180);
  const receivedAt = parseDate(req.body.receivedAt, new Date());
  const phonesInput = Array.isArray(req.body.phones) ? req.body.phones : [];
  if (!supplier || !receivedAt) throw httpError(400, 'Supplier and a valid receipt date are required.');
  if (!phonesInput.length || phonesInput.length > 500) throw httpError(400, 'Add between 1 and 500 individual phones to a receipt.');
  const phones = phonesInput.map((item, index) => ({
    modelId: cleanText(item.modelId, 80),
    serialNumber: normalizeIdentifier(item.serialNumber) || null,
    imei: normalizeIdentifier(item.imei) || null,
    imei2: normalizeIdentifier(item.imei2) || null,
    notes: cleanText(item.notes, 1000) || null,
    index: index + 1,
  }));
  const identifierSet = new Set();
  for (const item of phones) {
    if (!item.modelId || !item.imei || !item.imei2) throw httpError(400, `Phone ${item.index} needs a model, IMEI 1, and IMEI 2.`);
    for (const identifier of [item.imei, item.imei2]) {
      if (identifierSet.has(identifier)) throw httpError(409, `Identifier ${identifier} appears more than once in this receipt.`);
      identifierSet.add(identifier);
    }
    for (const imei of [item.imei, item.imei2]) if (!isValidImei(imei)) throw httpError(400, `Phone ${item.index} must have two valid 15-digit IMEI numbers.`);
  }
  const modelIds = [...new Set(phones.map((item) => item.modelId))];
  const models = await prisma.phoneModel.findMany({ where: { id: { in: modelIds }, isActive: true }, select: { id: true } });
  if (models.length !== modelIds.length) throw httpError(400, 'One or more selected phone models are missing or inactive.');

  const receipt = await prisma.$transaction(async (tx) => {
    // Serialize each IMEI claim and compare it against all existing identifier columns.
    const identifiers = [...new Set(phones.flatMap((item) => [item.imei, item.imei2]))].sort();
    for (const identifier of identifiers) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${identifier}, 0))`;
    }
    const duplicate = await tx.phone.findFirst({ where: { OR: identifiers.flatMap((identifier) => [
      { serialNumber: identifier }, { imei: identifier }, { imei2: identifier },
    ]) }, select: { serialNumber: true, imei: true, imei2: true } });
    if (duplicate) throw httpError(409, 'A serial number or IMEI is already registered. Check all identifiers and try again.');
    const createdReceipt = await tx.phoneReceipt.create({ data: {
      supplier,
      receivedAt,
      reference: cleanText(req.body.reference, 180) || null,
      notes: cleanText(req.body.notes, 2000) || null,
      receivedById: req.user.id,
    } });
    const phoneRows = phones.map(({ index, ...item }) => ({ ...item, receiptId: createdReceipt.id, receivedAt, status: 'AVAILABLE' }));
    await tx.phone.createMany({ data: phoneRows });
    const savedPhones = await tx.phone.findMany({ where: { receiptId: createdReceipt.id }, select: { id: true, status: true } });
    if (savedPhones.length !== phoneRows.length) throw httpError(500, 'Receipt could not be recorded completely.');
    await tx.phoneMovement.createMany({ data: savedPhones.map((phone) => ({ phoneId: phone.id, action: 'RECEIVED', actorId: req.user.id, previousStatus: 'AVAILABLE', newStatus: 'AVAILABLE', notes: `Receipt ${createdReceipt.id}` })) });
    await writeAudit(tx, { actorId: req.user.id, action: 'PHONE_STOCK_RECEIVED', resourceType: 'PhoneReceipt', resourceId: createdReceipt.id, after: { supplier, receivedAt, quantity: savedPhones.length, reference: createdReceipt.reference } });
    return { ...createdReceipt, quantity: savedPhones.length };
  }, { maxWait: 10000, timeout: 30000 });
  res.status(201).json({ receipt });
}));

router.get('/receipts', requireRole('ADMIN'), wrap(async (_req, res) => {
  const receipts = await prisma.phoneReceipt.findMany({ orderBy: { receivedAt: 'desc' }, take: 100, include: { receivedBy: { select: { id: true, firstName: true, lastName: true } }, _count: { select: { phones: true } } } });
  res.json({ data: receipts });
}));

router.get('/agents', wrap(async (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
  const search = cleanText(req.query.search, 120);
  const sort = ['stock-asc', 'stock-desc'].includes(String(req.query.sort || '').toLowerCase()) ? String(req.query.sort).toLowerCase() : 'name';
  const roster = await fetchEligibleMoolaAgents(req, { page, limit, sort, ...(search ? { search } : {}) });
  const rosterAgents = Array.isArray(roster.data) ? roster.data : [];
  await Promise.all(rosterAgents.map((agent) => cacheMoolaAgent(prisma, agent)));
  const agentIds = rosterAgents.map((agent) => String(agent.id));
  const counts = agentIds.length ? await prisma.phone.groupBy({
    by: ['holderMoolaAgentId'],
    where: { holderMoolaAgentId: { in: agentIds }, status: 'ASSIGNED' },
    _count: { _all: true },
  }) : [];
  const phoneCounts = new Map(counts.map((row) => [row.holderMoolaAgentId, row._count._all]));
  const phonesHeld = agentIds.length ? await prisma.phone.findMany({
    where: { holderMoolaAgentId: { in: agentIds }, status: 'ASSIGNED' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, serialNumber: true, imei: true, imei2: true, holderMoolaAgentId: true, model: { select: { brand: true, name: true } } },
  }) : [];
  const phonesByAgent = new Map();
  for (const phone of phonesHeld) {
    const rows = phonesByAgent.get(phone.holderMoolaAgentId) || [];
    rows.push(phone);
    phonesByAgent.set(phone.holderMoolaAgentId, rows);
  }
  res.json({
    data: rosterAgents.map((agent) => ({
      id: String(agent.id),
      externalAgentId: String(agent.id),
      agentCode: String(agent.loginName || ''),
      agentId: String(agent.loginName || agent.id),
      name: agent.name,
      loginName: agent.loginName,
      phoneNumber: agent.phoneNumber,
      territory: { name: agent.district || '' },
      sector: { name: agent.sector || '' },
      isOnHold: Boolean(agent.isOnHold),
      phonesHeld: phonesByAgent.get(String(agent.id)) || [],
      phoneCount: phoneCounts.get(String(agent.id)) || 0,
      allocationLimit: agentAllocationLimit(),
    })),
    total: roster.total || 0,
    page: roster.page || page,
    limit: roster.limit || limit,
    pages: roster.pages || 0,
    fetchedAt: roster.fetchedAt,
    stale: roster.stale,
  });
}));

router.get('/champions', wrap(async (req, res) => {
  let where = {};
  if (req.user.role === 'TC') where = { tcId: req.user.id };
  if (req.user.role === 'PHONE_CHAMPION') where = { championId: req.user.id };
  const assignments = await prisma.phoneChampionAssignment.findMany({
    where: { ...where, ...(req.query.includeInactive === 'true' && req.user.role === 'ADMIN' ? {} : { isActive: true }) },
    orderBy: { createdAt: 'desc' },
    include: {
      tc: { select: { id: true, firstName: true, lastName: true, email: true } },
      champion: { select: { id: true, username: true, firstName: true, lastName: true, email: true, phoneNumber: true, isActive: true } },
      territory: { select: { id: true, name: true, type: true } },
    },
  });
  const championIds = [...new Set(assignments.map((item) => item.championId))];
  const counts = championIds.length ? await prisma.phone.groupBy({
    by: ['holderUserId'],
    where: { holderUserId: { in: championIds }, status: 'ASSIGNED' },
    _count: { _all: true },
  }) : [];
  const phoneCounts = new Map(counts.map((row) => [row.holderUserId, row._count._all]));
  res.json({ data: assignments.map((item) => ({ ...item, phoneCount: phoneCounts.get(item.championId) || 0 })) });
}));

router.post('/champions', requireRole('ADMIN', 'TC'), wrap(async (req, res) => {
  const firstName = cleanText(req.body.firstName, 100);
  const lastName = cleanText(req.body.lastName, 100);
  const email = cleanText(req.body.email, 254).toLowerCase();
  const phoneNumber = cleanText(req.body.phoneNumber, 40) || null;
  const territoryId = cleanText(req.body.territoryId, 80);
  if (!firstName || !lastName || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !territoryId) throw httpError(400, 'First name, last name, valid email and assigned territory are required.');
  const territory = await prisma.territory.findUnique({ where: { id: territoryId }, select: { id: true, name: true, type: true, isActive: true } });
  if (!territory || !territory.isActive || territory.type !== 'SECTOR') throw httpError(400, 'Choose an active sector inside an assigned district.');

  let tcId = req.user.id;
  if (req.user.role === 'ADMIN' && req.body.tcId) tcId = cleanText(req.body.tcId, 80);
  const tc = await prisma.user.findUnique({ where: { id: tcId }, select: { id: true, role: true, isActive: true } });
  if (!tc || tc.role !== 'TC' || !tc.isActive) throw httpError(400, 'Choose an active TC.');
  const tcAssignments = await prisma.tcTerritoryAssignment.findMany({ where: { tcId, isActive: true }, select: { territoryId: true } });
  const assignedIds = new Set(tcAssignments.map((item) => item.territoryId));
  const withinTcArea = await isTerritoryWithinAssignments(prisma, territory.id, assignedIds);
  if (!withinTcArea) throw httpError(403, 'The selected territory is outside the TC’s active assignments.');

  const usernameBase = email.split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 36) || 'champion';
  const possibleMatches = await prisma.user.findMany({
    where: { OR: [{ email: { equals: email, mode: 'insensitive' } }, ...(phoneNumber ? [{ phoneNumber }] : [])] },
    select: { id: true, username: true, email: true, role: true, isActive: true, firstName: true, lastName: true, phoneNumber: true },
  });
  if (possibleMatches.length > 1) throw httpError(409, 'The email and phone number match different existing accounts. Ask an administrator to review them; no duplicate account was created.');
  const conflicting = possibleMatches.find((user) => user.role !== 'PHONE_CHAMPION');
  if (conflicting) throw httpError(409, 'An account already matches this email or phone number with another role. No duplicate account was created. Ask an administrator to review it.');
  const existingChampion = possibleMatches[0] || null;
  if (existingChampion && !existingChampion.isActive) throw httpError(409, 'A matching Phone Champion account is inactive. An administrator must reactivate it before assignment.');
  if (existingChampion && existingChampion.email.toLowerCase() !== email) throw httpError(409, 'The phone number belongs to a Phone Champion account with a different email. Ask an administrator to review the account; no duplicate was created.');
  const existingAssignment = existingChampion ? await prisma.phoneChampionAssignment.findFirst({ where: { championId: existingChampion.id, isActive: true } }) : null;
  if (existingAssignment) throw httpError(409, 'This Champion already has an active territory assignment. End that assignment before registering or assigning them again.');

  let temporaryPassword = null;
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  let champion = existingChampion;
  const assignment = await prisma.$transaction(async (tx) => {
    if (!champion) {
      temporaryPassword = crypto.randomBytes(15).toString('base64url');
      const passwordHash = await bcrypt.hash(temporaryPassword, 12);
      champion = await tx.user.create({ data: {
        username: `${usernameBase}-${crypto.randomBytes(3).toString('hex')}`,
        email,
        phoneNumber,
        passwordHash,
        mustChangePassword: true,
        passwordResetExpiresAt: expiresAt,
        role: 'PHONE_CHAMPION',
        firstName,
        lastName,
      }, select: { id: true, username: true, email: true, role: true, firstName: true, lastName: true, phoneNumber: true } });
    }
    const createdAssignment = await tx.phoneChampionAssignment.create({ data: { tcId, championId: champion.id, territoryId, assignedById: req.user.id } });
    await writeAudit(tx, { actorId: req.user.id, action: 'PHONE_CHAMPION_ASSIGNED', resourceType: 'PhoneChampionAssignment', resourceId: createdAssignment.id, after: { tcId, championId: champion.id, territoryId }, context: { accountCreated: !existingChampion } });
    return createdAssignment;
  }, { maxWait: 10000, timeout: 30000 });
  if (temporaryPassword) {
    const emailResult = await sendAccountSetupEmail({ to: champion.email, firstName: champion.firstName, username: champion.username, temporaryPassword, expiresAt });
    return res.status(201).json({ champion, assignment, accountCreated: true, emailSent: emailResult.sent, emailIssue: emailResult.sent ? null : emailResult.reason, temporaryPassword, expiresAt: expiresAt.toISOString() });
  }
  res.status(200).json({ champion, assignment, accountCreated: false, emailSent: false });
}));

router.post('/champions/:assignmentId/reset-credentials', requireRole('ADMIN', 'TC'), wrap(async (req, res) => {
  const assignment = await prisma.phoneChampionAssignment.findUnique({
    where: { id: req.params.assignmentId },
    include: { champion: { select: { id: true, username: true, email: true, firstName: true, role: true, isActive: true } } },
  });
  if (!assignment || !assignment.isActive) throw httpError(404, 'Active Champion assignment not found.');
  if (req.user.role === 'TC' && assignment.tcId !== req.user.id) throw httpError(403, 'You can only reset credentials for Champions assigned to you.');
  if (!assignment.champion.isActive || assignment.champion.role !== 'PHONE_CHAMPION') throw httpError(409, 'This Champion account is inactive or unavailable.');

  const temporaryPassword = crypto.randomBytes(18).toString('base64url');
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: assignment.champion.id },
      data: {
        passwordHash,
        mustChangePassword: true,
        passwordResetExpiresAt: expiresAt,
        tokenVersion: { increment: 1 },
      },
    });
    await writeAudit(tx, {
      actorId: req.user.id,
      action: 'PHONE_CHAMPION_CREDENTIALS_RESET',
      resourceType: 'User',
      resourceId: assignment.champion.id,
      after: { role: 'PHONE_CHAMPION', assignmentId: assignment.id, temporaryPasswordExpiresAt: expiresAt.toISOString() },
    });
  });

  const emailResult = await sendAccountSetupEmail({
    to: assignment.champion.email,
    firstName: assignment.champion.firstName,
    username: assignment.champion.username,
    temporaryPassword,
    expiresAt,
  });
  res.json({
    champion: { id: assignment.champion.id, username: assignment.champion.username, email: assignment.champion.email },
    temporaryPassword,
    expiresAt: expiresAt.toISOString(),
    emailSent: emailResult.sent,
    emailIssue: emailResult.sent ? null : emailResult.reason,
  });
}));

router.post('/champions/:assignmentId/deactivate', requireRole('ADMIN', 'TC'), wrap(async (req, res) => {
  const assignment = await prisma.phoneChampionAssignment.findUnique({ where: { id: req.params.assignmentId } });
  if (!assignment || !assignment.isActive) throw httpError(404, 'Active Champion assignment not found.');
  if (req.user.role === 'TC' && assignment.tcId !== req.user.id) throw httpError(403, 'You can only manage Champions assigned to you.');
  const [heldPhones, pendingTransfers] = await Promise.all([
    prisma.phone.count({ where: { holderUserId: assignment.championId, status: 'ASSIGNED' } }),
    prisma.phoneTransfer.count({ where: { recipientUserId: assignment.championId, status: 'PENDING' } }),
  ]);
  if (heldPhones || pendingTransfers) throw httpError(409, `Move or return the Champion’s ${heldPhones} held phone${heldPhones === 1 ? '' : 's'} and resolve ${pendingTransfers} pending transfer${pendingTransfers === 1 ? '' : 's'} before ending this assignment.`);
  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.phoneChampionAssignment.update({ where: { id: assignment.id }, data: { isActive: false, endedAt: new Date() } });
    await writeAudit(tx, { actorId: req.user.id, action: 'PHONE_CHAMPION_UNASSIGNED', resourceType: 'PhoneChampionAssignment', resourceId: result.id, before: assignment, after: result });
    return result;
  });
  res.json(updated);
}));

router.get('/users', wrap(async (req, res) => {
  if (req.user.role === 'PHONE_CHAMPION') return res.json({ data: [] });
  const where = req.user.role === 'ADMIN'
    ? { role: { in: ['TC', 'PHONE_CHAMPION'] }, isActive: true }
    : { role: 'PHONE_CHAMPION', isActive: true, phoneChampionAssignmentsAsChampion: { some: { tcId: req.user.id, isActive: true } } };
  const users = await prisma.user.findMany({ where, select: { id: true, role: true, firstName: true, lastName: true, email: true, phoneNumber: true }, orderBy: [{ role: 'asc' }, { lastName: 'asc' }, { firstName: 'asc' }], take: 500 });
  res.json({ data: users });
}));

router.get('/inventory', wrap(async (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
  const where = await inventoryWhere(req);
  if (req.query.status) {
    const status = cleanText(req.query.status, 40).toUpperCase();
    if (!['AVAILABLE', 'ASSIGNED', 'SOLD', 'RETURNED', 'DAMAGED', 'LOST', 'UNDER_INVESTIGATION'].includes(status)) throw httpError(400, 'Choose a valid inventory status.');
    where.status = status;
  }
  if (req.query.modelId) where.modelId = cleanText(req.query.modelId, 80);
  if (req.query.holderUserId) where.holderUserId = cleanText(req.query.holderUserId, 80);
  if (req.query.agentId) where.holderMoolaAgentId = cleanText(req.query.agentId, 180);
  if (req.query.holderRole) {
    const holderRole = cleanText(req.query.holderRole, 40).toUpperCase();
    if (!['ORGANIZATION', 'TC', 'PHONE_CHAMPION', 'AGENT'].includes(holderRole)) throw httpError(400, 'Choose a valid holder type.');
    if (holderRole === 'ORGANIZATION') { where.holderUserId = null; where.holderAgentId = null; where.holderMoolaAgentId = null; }
    else if (holderRole === 'AGENT') { where.holderMoolaAgentId = { not: null }; where.holderAgentId = null; }
    else { where.holderAgentId = null; where.holderMoolaAgentId = null; where.holderUser = { is: { role: holderRole } }; }
  }
  if (req.query.transferStatus) {
    const transferStatus = cleanText(req.query.transferStatus, 40).toUpperCase();
    if (!['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED'].includes(transferStatus)) throw httpError(400, 'Choose a valid transfer status.');
    where.transferItems = { some: { transfer: { is: { status: transferStatus } } } };
  }
  const fromDate = parseDate(req.query.fromDate);
  const toDate = endOfDate(req.query.toDate);
  if (req.query.fromDate && !fromDate) throw httpError(400, 'fromDate must be a valid date.');
  if (req.query.toDate && !toDate) throw httpError(400, 'toDate must be a valid date.');
  if (fromDate || toDate) where.receivedAt = { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) };
  const search = cleanText(req.query.search, 120);
  if (search) where.AND = [...(where.AND || []), { OR: [
    { serialNumber: { contains: search, mode: 'insensitive' } },
    { imei: { contains: search } },
    { imei2: { contains: search } },
    { model: { is: { brand: { contains: search, mode: 'insensitive' } } } },
    { model: { is: { name: { contains: search, mode: 'insensitive' } } } },
    ...(req.user.role === 'ADMIN' ? [{ holderUser: { is: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }] } } }] : []),
    ...(req.user.role === 'ADMIN' ? [{ holderAgent: { is: { OR: [{ name: { contains: search, mode: 'insensitive' } }, { agentId: { contains: search, mode: 'insensitive' } }] } } }] : []),
    ...(req.user.role === 'ADMIN' ? [{ holderMoolaAgent: { is: { OR: [{ name: { contains: search, mode: 'insensitive' } }, { loginName: { contains: search, mode: 'insensitive' } }] } } }] : []),
  ] }];
  const [total, data] = await Promise.all([
    prisma.phone.count({ where }),
    prisma.phone.findMany({ where, include: { model: true, receipt: { select: { supplier: true, reference: true, receivedAt: true } }, holderUser: { select: { id: true, role: true, firstName: true, lastName: true } }, holderAgent: { select: { id: true, agentId: true, name: true } }, holderMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true, district: true, sector: true } }, pendingTransfer: { select: { id: true, status: true, requestedAt: true } } }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
  ]);
  res.json({ data, total, page, limit, pages: Math.ceil(total / limit) });
}));

router.get('/inventory/:id/history', wrap(async (req, res) => {
  const where = await inventoryWhere(req);
  const phone = await prisma.phone.findFirst({ where: { AND: [where, { id: req.params.id }] }, include: { model: true, receipt: true, holderUser: { select: { id: true, role: true, firstName: true, lastName: true } }, holderAgent: { select: { id: true, agentId: true, name: true } }, holderMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true, district: true, sector: true } } } });
  if (!phone) throw httpError(404, 'Phone not found in your authorized inventory.');
  const movements = await prisma.phoneMovement.findMany({ where: { phoneId: phone.id }, include: { actor: { select: { id: true, role: true, firstName: true, lastName: true } }, fromUser: { select: { id: true, role: true, firstName: true, lastName: true } }, toUser: { select: { id: true, role: true, firstName: true, lastName: true } }, fromAgent: { select: { id: true, agentId: true, name: true } }, toAgent: { select: { id: true, agentId: true, name: true } }, fromMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true } }, toMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true } } }, orderBy: { createdAt: 'asc' } });
  res.json({ phone, movements });
}));

router.patch('/inventory/:id/status', requireRole('ADMIN'), wrap(async (req, res) => {
  const allowed = new Set(['RETURNED', 'DAMAGED', 'LOST', 'UNDER_INVESTIGATION', 'AVAILABLE']);
  const status = cleanText(req.body.status, 40).toUpperCase();
  if (!allowed.has(status)) throw httpError(400, 'Choose a supported inventory status.');
  const note = cleanText(req.body.note, 1000) || null;
  const updated = await prisma.$transaction(async (tx) => {
    const before = await tx.phone.findUnique({ where: { id: req.params.id } });
    if (!before) throw httpError(404, 'Phone not found.');
    if (before.pendingTransferId) throw httpError(409, 'Resolve the pending transfer before changing this phone status.');
    if (before.status === 'SOLD') throw httpError(409, 'A sold phone cannot be returned to stock through this action.');
    if (status === 'AVAILABLE' && !['RETURNED', 'DAMAGED', 'UNDER_INVESTIGATION'].includes(before.status)) throw httpError(409, 'Only returned or reviewed stock can be marked available.');
    const data = { status, ...(status === 'RETURNED' || status === 'AVAILABLE' ? { holderUserId: null, holderAgentId: null, holderMoolaAgentId: null } : {}) };
    const phone = await tx.phone.update({ where: { id: before.id }, data });
    await tx.phoneMovement.create({ data: { phoneId: phone.id, action: status === 'RETURNED' ? 'RETURNED' : 'STATUS_UPDATED', fromUserId: before.holderUserId, fromAgentId: before.holderAgentId, fromMoolaAgentId: before.holderMoolaAgentId, actorId: req.user.id, previousStatus: before.status, newStatus: status, notes: note } });
    await writeAudit(tx, { actorId: req.user.id, action: `PHONE_${status}`, resourceType: 'Phone', resourceId: phone.id, before, after: phone, context: { note } });
    return phone;
  });
  res.json(updated);
}));

function validateTransferReason(value) { return cleanText(value, 1000) || null; }

async function checkRecipientUser(req, recipient, client = prisma) {
  if (!recipient || !recipient.isActive) throw httpError(404, 'Active recipient account not found.');
  if (!['TC', 'PHONE_CHAMPION'].includes(recipient.role)) throw httpError(400, 'Phone transfers can only be sent to a TC or Phone Champion account.');
  if (recipient.role === 'TC') {
    const activeAreas = await client.tcTerritoryAssignment.count({ where: { tcId: recipient.id, isActive: true, territory: { is: { isActive: true } } } });
    if (!activeAreas) throw httpError(409, 'This TC has no active territory assignment and cannot receive stock yet.');
  } else {
    const assignment = await client.phoneChampionAssignment.findFirst({ where: { championId: recipient.id, isActive: true }, select: { tcId: true } });
    if (!assignment) throw httpError(409, 'This Phone Champion has no active territory assignment and cannot receive stock yet.');
  }
  if (req.user.role === 'ADMIN') return;
  if (req.user.role === 'TC') {
    if (recipient.role !== 'PHONE_CHAMPION') throw httpError(403, 'TCs can send user transfers only to their assigned Phone Champions.');
    const assignment = await client.phoneChampionAssignment.findFirst({ where: { tcId: req.user.id, championId: recipient.id, isActive: true }, select: { id: true } });
    if (!assignment) throw httpError(403, 'This Phone Champion is not assigned to you.');
    return;
  }
  throw httpError(403, 'Phone Champions can distribute stock to Agents, not other users.');
}

router.post('/transfers', wrap(async (req, res) => {
  const ids = Array.isArray(req.body.phoneIds) ? [...new Set(req.body.phoneIds.map((id) => cleanText(id, 80)).filter(Boolean))] : [];
  if (!ids.length || ids.length > 100) throw httpError(400, 'Select between 1 and 100 individual phones.');
  const recipientUserId = cleanText(req.body.recipientUserId, 80) || null;
  const recipientMoolaAgentId = cleanText(req.body.recipientMoolaAgentId, 180) || null;
  if (Boolean(recipientUserId) === Boolean(recipientMoolaAgentId)) throw httpError(400, 'Choose exactly one recipient: a TC/Champion account or a Moola Plus Agent.');
  let moolaRosterAgent = null;
  if (recipientMoolaAgentId) {
    const roster = await fetchEligibleMoolaAgents(req, { agentIds: recipientMoolaAgentId, page: 1, limit: 1 });
    moolaRosterAgent = (roster.data || []).find((agent) => String(agent.id) === recipientMoolaAgentId) || null;
    if (!moolaRosterAgent || moolaRosterAgent.isOnHold) throw httpError(404, 'Choose an eligible Moola Plus Agent in your assigned territory.');
  }
  const reason = validateTransferReason(req.body.reason);
  const result = await prisma.$transaction(async (tx) => {
    const phones = await tx.phone.findMany({ where: { id: { in: ids }, pendingTransferId: null }, orderBy: { id: 'asc' } });
    if (phones.length !== ids.length) throw httpError(409, 'One or more phones are missing or already reserved by another transfer.');
    const senderUserId = phones[0].holderUserId || null;
    const senderAgentId = phones[0].holderAgentId || null;
    const senderMoolaAgentId = phones[0].holderMoolaAgentId || null;
    if (senderAgentId || senderMoolaAgentId || phones.some((phone) => phone.holderUserId !== senderUserId || phone.holderAgentId !== senderAgentId || phone.holderMoolaAgentId !== senderMoolaAgentId)) throw httpError(409, 'A transfer must contain phones from one current holder. Agents cannot initiate transfers.');
    if (req.user.role !== 'ADMIN' && senderUserId !== req.user.id) throw httpError(403, 'You can only transfer phones currently held by your account.');
    if (req.user.role === 'ADMIN' && senderUserId !== null) throw httpError(403, 'Administrators can transfer central stock only. Stock held by a TC or Champion must be transferred by that holder.');
    if (phones.some((phone) => !['AVAILABLE', 'ASSIGNED'].includes(phone.status))) throw httpError(409, 'Only available or assigned phones can be transferred.');

    let recipientMoolaAgent = null;
    let recipientUser = null;
    if (recipientUserId) {
      recipientUser = await tx.user.findUnique({ where: { id: recipientUserId }, select: { id: true, role: true, isActive: true } });
      await checkRecipientUser(req, recipientUser, tx);
    } else {
      recipientMoolaAgent = await cacheMoolaAgent(tx, moolaRosterAgent);
      if (!recipientMoolaAgent || recipientMoolaAgent.isOnHold) throw httpError(404, 'Choose an eligible Moola Plus Agent in your assigned territory.');
      if (req.user.role === 'ADMIN') throw httpError(403, 'Admins must route phones through a TC or Phone Champion.');
      await tx.$queryRaw`SELECT "externalAgentId" FROM "PhoneMoolaAgent" WHERE "externalAgentId" = ${recipientMoolaAgent.externalAgentId} FOR UPDATE`;
      const allocationLimit = agentAllocationLimit();
      const alreadyHeld = await tx.phone.count({ where: { holderMoolaAgentId: recipientMoolaAgent.externalAgentId, status: 'ASSIGNED' } });
      if (alreadyHeld + phones.length > allocationLimit) throw httpError(409, `This Moola Plus Agent can hold up to ${allocationLimit} phones; ${alreadyHeld} are already assigned.`);
    }

    const immediateHandoff = Boolean(recipientMoolaAgent);
    const transfer = await tx.phoneTransfer.create({ data: {
      status: immediateHandoff ? 'ACCEPTED' : 'PENDING',
      senderUserId,
      recipientUserId,
      recipientMoolaAgentId,
      requestedById: req.user.id,
      ...(immediateHandoff ? { reviewedById: req.user.id, reviewedAt: new Date(), reviewNote: 'Distributor confirmed the physical handoff.' } : {}),
      reason,
    } });
    await tx.phoneTransferItem.createMany({ data: phones.map((phone) => ({ transferId: transfer.id, phoneId: phone.id })) });
    for (const phone of phones) {
      const reserved = await tx.phone.updateMany({
        where: { id: phone.id, pendingTransferId: null, holderUserId: senderUserId, holderAgentId: null, holderMoolaAgentId: null, status: phone.status },
        data: immediateHandoff ? { pendingTransferId: transfer.id } : { pendingTransferId: transfer.id },
      });
      if (reserved.count !== 1) throw httpError(409, 'A phone changed holder while this transfer was being created. Refresh inventory and retry.');
    }
    if (immediateHandoff) {
      for (const phone of phones) {
        await tx.phone.update({ where: { id: phone.id }, data: { holderUserId: null, holderAgentId: null, holderMoolaAgentId: recipientMoolaAgent.externalAgentId, pendingTransferId: null, status: 'ASSIGNED' } });
        await tx.phoneMovement.create({ data: { phoneId: phone.id, action: 'DISTRIBUTED_TO_MOOLA_PLUS_AGENT', fromUserId: phone.holderUserId, toMoolaAgentId: recipientMoolaAgent.externalAgentId, actorId: req.user.id, transferId: transfer.id, previousStatus: phone.status, newStatus: 'ASSIGNED', notes: reason } });
      }
    } else {
      await tx.phoneMovement.createMany({ data: phones.map((phone) => ({ phoneId: phone.id, action: 'TRANSFER_REQUESTED', fromUserId: senderUserId, toUserId: recipientUser.id, actorId: req.user.id, transferId: transfer.id, previousStatus: phone.status, newStatus: phone.status, notes: reason })) });
    }
    await writeAudit(tx, { actorId: req.user.id, action: immediateHandoff ? 'PHONE_DISTRIBUTED_TO_MOOLA_PLUS_AGENT' : 'PHONE_TRANSFER_REQUESTED', resourceType: 'PhoneTransfer', resourceId: transfer.id, after: { status: transfer.status, senderUserId, recipientUserId, recipientMoolaAgentId, phoneIds: ids }, context: { reason } });
    const complete = await tx.phoneTransfer.findUnique({ where: { id: transfer.id }, include: { items: { include: { phone: { include: { model: true, holderMoolaAgent: true } } } }, recipientUser: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientAgent: { select: agentSelect() }, recipientMoolaAgent: true, requestedBy: { select: { id: true, role: true, firstName: true, lastName: true } } } });
    return complete;
  }, { maxWait: 10000, timeout: 30000 });
  if (result.recipientUserId && result.status === 'PENDING') publish(result.recipientUserId, 'transfer', { transferId: result.id, status: result.status });
  publish(result.requestedById, 'transfer', { transferId: result.id, status: result.status });
  res.status(201).json({ transfer: result, recipientAcknowledgement: result.recipientAgentId || result.recipientMoolaAgentId ? 'Distributor-confirmed handoff' : 'Recipient acceptance required' });
}));

router.get('/transfers', wrap(async (req, res) => {
  const scope = req.user.role === 'ADMIN' ? {} : { OR: [
    { requestedById: req.user.id },
    { recipientUserId: req.user.id },
    ...(req.user.role === 'TC' ? [{ recipientAgent: { is: await getAgentScope(req) } }] : []),
    ...(req.user.role === 'PHONE_CHAMPION' ? [{ recipientAgent: { is: await getAgentScope(req) } }] : []),
    ...(req.user.role === 'TC' ? [{ recipientMoolaAgent: { is: await getMoolaAgentScope(req) } }] : []),
    ...(req.user.role === 'PHONE_CHAMPION' ? [{ recipientMoolaAgent: { is: await getMoolaAgentScope(req) } }] : []),
  ] };
  const where = { AND: [scope] };
  if (req.query.status) where.AND.push({ status: cleanText(req.query.status, 40).toUpperCase() });
  const search = cleanText(req.query.search, 120);
  if (search) where.AND.push({ OR: [
    { senderUser: { is: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }, { username: { contains: search, mode: 'insensitive' } }] } } },
    { recipientUser: { is: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }, { username: { contains: search, mode: 'insensitive' } }] } } },
    { requestedBy: { is: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }, { username: { contains: search, mode: 'insensitive' } }] } } },
    { recipientAgent: { is: { OR: [{ name: { contains: search, mode: 'insensitive' } }, { agentId: { contains: search, mode: 'insensitive' } }] } } },
    { recipientMoolaAgent: { is: { OR: [{ name: { contains: search, mode: 'insensitive' } }, { loginName: { contains: search, mode: 'insensitive' } }] } } },
    { items: { some: { phone: { is: { OR: [{ serialNumber: { contains: search, mode: 'insensitive' } }, { imei: { contains: search } }, { imei2: { contains: search } }, { model: { is: { brand: { contains: search, mode: 'insensitive' } } } }, { model: { is: { name: { contains: search, mode: 'insensitive' } } } }] } } } } },
  ] });
  const transfers = await prisma.phoneTransfer.findMany({ where, orderBy: { requestedAt: 'desc' }, take: 200, include: { items: { include: { phone: { include: { model: true, holderMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true } } } } } }, senderUser: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientUser: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientAgent: { select: { id: true, agentId: true, name: true } }, recipientMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true } }, requestedBy: { select: { id: true, role: true, firstName: true, lastName: true } }, reviewedBy: { select: { id: true, role: true, firstName: true, lastName: true } } } });
  res.json({ data: transfers });
}));

router.post('/transfers/:id/accept', wrap(async (req, res) => {
  if (!['TC', 'PHONE_CHAMPION'].includes(req.user.role)) throw httpError(403, 'Only the receiving TC or Phone Champion can accept this transfer.');
  const transfer = await prisma.$transaction(async (tx) => {
    const before = await tx.phoneTransfer.findUnique({ where: { id: req.params.id }, include: { items: { include: { phone: true } } } });
    if (!before || before.status !== 'PENDING' || before.recipientUserId !== req.user.id) throw httpError(409, 'This transfer is unavailable, already reviewed, or assigned to another recipient.');
    const claimed = await tx.phoneTransfer.updateMany({ where: { id: before.id, status: 'PENDING', recipientUserId: req.user.id }, data: { status: 'ACCEPTED', reviewedById: req.user.id, reviewedAt: new Date(), reviewNote: cleanText(req.body.note, 1000) || null } });
    if (claimed.count !== 1) throw httpError(409, 'This transfer was already reviewed.');
    for (const item of before.items) {
      const phone = item.phone;
      const changed = await tx.phone.updateMany({ where: { id: phone.id, pendingTransferId: before.id, holderUserId: before.senderUserId, holderAgentId: null, holderMoolaAgentId: null }, data: { holderUserId: req.user.id, holderAgentId: null, holderMoolaAgentId: null, pendingTransferId: null, status: 'ASSIGNED' } });
      if (changed.count !== 1) throw httpError(409, 'A reserved phone changed before acceptance; this transfer was not completed.');
      await tx.phoneMovement.create({ data: { phoneId: phone.id, action: 'TRANSFER_ACCEPTED', fromUserId: phone.holderUserId, toUserId: req.user.id, actorId: req.user.id, transferId: before.id, previousStatus: phone.status, newStatus: 'ASSIGNED', notes: before.reason } });
    }
    const updated = await tx.phoneTransfer.findUnique({ where: { id: before.id }, include: { items: { include: { phone: { include: { model: true } } } }, requestedBy: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientUser: { select: { id: true, role: true, firstName: true, lastName: true } } } });
    await writeAudit(tx, { actorId: req.user.id, action: 'PHONE_TRANSFER_ACCEPTED', resourceType: 'PhoneTransfer', resourceId: before.id, before: { status: before.status }, after: { status: 'ACCEPTED' } });
    return updated;
  }, { maxWait: 10000, timeout: 30000 });
  publish(transfer.requestedById, 'transfer', { transferId: transfer.id, status: transfer.status });
  publish(transfer.recipientUserId, 'transfer', { transferId: transfer.id, status: transfer.status });
  res.json({ transfer });
}));

router.post('/transfers/:id/reject', wrap(async (req, res) => {
  const result = await reviewPendingTransfer(req, 'REJECTED');
  res.json(result);
}));

router.post('/transfers/:id/cancel', wrap(async (req, res) => {
  const transfer = await prisma.phoneTransfer.findUnique({ where: { id: req.params.id }, select: { requestedById: true } });
  if (!transfer || (req.user.role !== 'ADMIN' && transfer.requestedById !== req.user.id)) throw httpError(404, 'Transfer not found.');
  const result = await reviewPendingTransfer(req, 'CANCELLED');
  res.json(result);
}));

router.post('/transfers/:id/reverse', requireRole('ADMIN', 'TC', 'PHONE_CHAMPION'), wrap(async (req, res) => {
  const note = cleanText(req.body.note, 1000);
  if (!note) throw httpError(400, 'Add a reason before reversing this Agent handoff.');
  const requestedPhoneIds = Array.isArray(req.body.phoneIds) ? [...new Set(req.body.phoneIds.map((id) => cleanText(id, 80)).filter(Boolean))] : [];
  if (!requestedPhoneIds.length || requestedPhoneIds.length > 100) throw httpError(400, 'Select the phone or phones to return.');
  const transfer = await prisma.$transaction(async (tx) => {
    const before = await tx.phoneTransfer.findUnique({ where: { id: req.params.id }, include: { items: { include: { phone: true } } } });
    if (!before || before.status !== 'ACCEPTED' || (!before.recipientAgentId && !before.recipientMoolaAgentId) || !before.senderUserId || !before.items.length) {
      throw httpError(409, 'Only a completed TC or Champion handoff to an Agent can be reversed.');
    }
    if (req.user.role !== 'ADMIN' && before.requestedById !== req.user.id) {
      throw httpError(403, 'You can only reverse an Agent handoff that you initiated.');
    }
    const selectedItems = before.items.filter((item) => requestedPhoneIds.includes(item.phoneId));
    if (selectedItems.length !== requestedPhoneIds.length) throw httpError(400, 'One or more selected phones are not part of this handoff.');
    for (const item of selectedItems) {
      await tx.$queryRaw`SELECT "id" FROM "Phone" WHERE "id" = ${item.phoneId}::uuid FOR UPDATE`;
      const returned = await tx.phone.updateMany({
        where: {
          id: item.phoneId,
          ...(before.recipientMoolaAgentId ? { holderMoolaAgentId: before.recipientMoolaAgentId, holderAgentId: null } : { holderAgentId: before.recipientAgentId, holderMoolaAgentId: null }),
          holderUserId: null,
          pendingTransferId: null,
          status: 'ASSIGNED',
        },
        data: { holderAgentId: null, holderMoolaAgentId: null, holderUserId: before.senderUserId, status: 'ASSIGNED' },
      });
      if (returned.count !== 1) throw httpError(409, 'A phone is no longer held by the Agent in this handoff. No phones were returned.');
      await tx.phoneMovement.create({ data: {
        phoneId: item.phoneId,
        action: 'TRANSFER_REVERSED',
        fromAgentId: before.recipientAgentId,
        fromMoolaAgentId: before.recipientMoolaAgentId,
        toUserId: before.senderUserId,
        actorId: req.user.id,
        transferId: before.id,
        previousStatus: 'ASSIGNED',
        newStatus: 'ASSIGNED',
        notes: note,
      } });
    }
    const phonesReturnedToSender = await tx.phone.count({ where: { id: { in: before.items.map((item) => item.phoneId) }, holderUserId: before.senderUserId, holderAgentId: null, holderMoolaAgentId: null, status: 'ASSIGNED' } });
    const fullyReversed = phonesReturnedToSender === before.items.length;
    if (fullyReversed) {
      const changed = await tx.phoneTransfer.updateMany({
        where: { id: before.id, status: 'ACCEPTED', ...(before.recipientMoolaAgentId ? { recipientMoolaAgentId: before.recipientMoolaAgentId } : { recipientAgentId: before.recipientAgentId }) },
        data: { status: 'CANCELLED', reviewedById: req.user.id, reviewedAt: new Date(), reviewNote: note },
      });
      if (changed.count !== 1) throw httpError(409, 'This handoff was already cancelled or changed.');
    }
    await writeAudit(tx, { actorId: req.user.id, action: 'PHONE_TRANSFER_REVERSED', resourceType: 'PhoneTransfer', resourceId: before.id, before: { status: before.status, recipientAgentId: before.recipientAgentId, recipientMoolaAgentId: before.recipientMoolaAgentId }, after: { status: fullyReversed ? 'CANCELLED' : 'ACCEPTED', senderUserId: before.senderUserId, phoneIds: selectedItems.map((item) => item.phoneId) }, context: { note, fullyReversed } });
    return tx.phoneTransfer.findUnique({ where: { id: before.id }, include: { items: { include: { phone: { include: { model: true, holderMoolaAgent: true } } } }, senderUser: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientAgent: { select: agentSelect() }, recipientMoolaAgent: true, requestedBy: { select: { id: true, role: true, firstName: true, lastName: true } }, reviewedBy: { select: { id: true, role: true, firstName: true, lastName: true } } } });
  }, { maxWait: 10000, timeout: 30000 });
  publish(transfer.requestedById, 'transfer', { transferId: transfer.id, status: transfer.status });
  res.json({ transfer });
}));

async function reviewPendingTransfer(req, status) {
  const result = await prisma.$transaction(async (tx) => {
    const before = await tx.phoneTransfer.findUnique({ where: { id: req.params.id }, include: { items: { include: { phone: true } } } });
    if (!before || before.status !== 'PENDING') throw httpError(409, 'This transfer is unavailable or already reviewed.');
    if (status === 'REJECTED' && before.recipientUserId !== req.user.id) throw httpError(403, 'Only the receiving account can reject this transfer.');
    if (status === 'CANCELLED' && req.user.role !== 'ADMIN' && before.requestedById !== req.user.id) throw httpError(403, 'Only the sender can cancel this transfer.');
    const changed = await tx.phoneTransfer.updateMany({ where: { id: before.id, status: 'PENDING' }, data: { status, reviewedById: req.user.id, reviewedAt: new Date(), reviewNote: cleanText(req.body.note, 1000) || null } });
    if (changed.count !== 1) throw httpError(409, 'This transfer was already reviewed.');
    const released = await tx.phone.updateMany({ where: { pendingTransferId: before.id }, data: { pendingTransferId: null } });
    if (released.count !== before.items.length) throw httpError(409, 'The phone reservation could not be released consistently.');
    await tx.phoneMovement.createMany({ data: before.items.map(({ phone }) => ({
      phoneId: phone.id,
      action: status === 'REJECTED' ? 'TRANSFER_REJECTED' : 'TRANSFER_CANCELLED',
      fromUserId: phone.holderUserId,
      toUserId: phone.holderUserId,
      actorId: req.user.id,
      transferId: before.id,
      previousStatus: phone.status,
      newStatus: phone.status,
      notes: cleanText(req.body.note, 1000) || before.reason,
    })) });
    const updated = await tx.phoneTransfer.findUnique({ where: { id: before.id }, include: { items: { include: { phone: { include: { model: true } } } }, requestedBy: { select: { id: true, role: true, firstName: true, lastName: true } }, recipientUser: { select: { id: true, role: true, firstName: true, lastName: true } } } });
    await writeAudit(tx, { actorId: req.user.id, action: `PHONE_TRANSFER_${status}`, resourceType: 'PhoneTransfer', resourceId: before.id, before: { status: before.status }, after: { status }, context: { note: updated.reviewNote } });
    return updated;
  }, { maxWait: 10000, timeout: 30000 });
  if (result.requestedById) publish(result.requestedById, 'transfer', { transferId: result.id, status: result.status });
  if (result.recipientUserId) publish(result.recipientUserId, 'transfer', { transferId: result.id, status: result.status });
  return { transfer: result };
}

router.get('/audit', requireRole('ADMIN'), wrap(async (req, res) => {
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 200) : 100;
  const where = {};
  const action = cleanText(req.query.action, 80);
  const resourceType = cleanText(req.query.resourceType, 80);
  if (action) where.action = action;
  if (resourceType) where.resourceType = resourceType;
  const fromDate = parseDate(req.query.fromDate);
  const toDate = endOfDate(req.query.toDate);
  if (req.query.fromDate && !fromDate) throw httpError(400, 'fromDate must be a valid date.');
  if (req.query.toDate && !toDate) throw httpError(400, 'toDate must be a valid date.');
  if (fromDate || toDate) where.createdAt = { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) };
  const search = cleanText(req.query.search, 120);
  if (search) where.OR = [
    { action: { contains: search, mode: 'insensitive' } },
    { resourceType: { contains: search, mode: 'insensitive' } },
    { resourceId: { contains: search, mode: 'insensitive' } },
    { actor: { is: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }] } } },
  ];
  const events = await prisma.phoneAuditEvent.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit, include: { actor: { select: { id: true, role: true, firstName: true, lastName: true } } } });
  res.json({ data: events });
}));

router.get('/sale-notifications', requireRole('ADMIN'), wrap(async (req, res) => {
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 25;
  const where = { NOT: { agentName: { equals: LIVE_AGENT_UAT_NAME, mode: 'insensitive' } } };
  const status = cleanText(req.query.status, 40).toUpperCase();
  if (status) {
    if (!['RECEIVED', 'PROCESSED', 'DUPLICATE', 'REJECTED'].includes(status)) throw httpError(400, 'Choose a valid notification status.');
    where.status = status;
  }
  const search = cleanText(req.query.search, 120);
  if (search) where.OR = [
    { notificationId: { contains: search, mode: 'insensitive' } },
    { agentId: { contains: search, mode: 'insensitive' } },
    { agentCode: { contains: search, mode: 'insensitive' } },
    { agentName: { contains: search, mode: 'insensitive' } },
    { agentUsername: { contains: search, mode: 'insensitive' } },
    { customerMsisdn: { contains: search, mode: 'insensitive' } },
    { saleId: { contains: search, mode: 'insensitive' } },
    { imei: { contains: search } },
  ];
  const groupSelection = {
    by: ['notificationId'],
    where,
    _count: { _all: true },
    _max: { receivedAt: true },
  };
  const [allGroups, groups] = await Promise.all([
    prisma.phoneSaleNotification.groupBy(groupSelection),
    prisma.phoneSaleNotification.groupBy({
      ...groupSelection,
      orderBy: { _max: { receivedAt: 'desc' } },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  const notificationIds = groups.map((group) => group.notificationId);
  const attempts = notificationIds.length ? await prisma.phoneSaleNotification.findMany({
    where: { AND: [where, { notificationId: { in: notificationIds } }] },
    orderBy: [{ receivedAt: 'desc' }, { attempt: 'desc' }],
    select: {
      id: true, notificationId: true, attempt: true, agentId: true, agentCode: true, agentName: true, agentUsername: true,
      customerFirstName: true, customerLastName: true, customerMsisdn: true, saleId: true, onboardDate: true,
      deviceName: true, imei: true, loanTitle: true, downPayment: true, loanAmount: true,
      storeName: true, storeAddress: true, repName: true, status: true, phoneId: true, errorMessage: true,
      receivedAt: true, processedAt: true,
    },
  }) : [];
  const attemptsByNotification = new Map();
  for (const attemptRow of attempts) {
    const rows = attemptsByNotification.get(attemptRow.notificationId) || [];
    rows.push(attemptRow);
    attemptsByNotification.set(attemptRow.notificationId, rows);
  }
  const countByNotification = new Map(groups.map((group) => [group.notificationId, group._count._all]));
  const data = notificationIds.flatMap((id) => {
    const rows = attemptsByNotification.get(id) || [];
    if (!rows.length) return [];
    const [latest, ...earlier] = rows;
    return [{
      ...latest,
      attemptCount: countByNotification.get(id) || rows.length,
      attempts: [latest, ...earlier].map((row) => ({ attempt: row.attempt, status: row.status, receivedAt: row.receivedAt, processedAt: row.processedAt, errorMessage: row.errorMessage })),
    }];
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ data, total: allGroups.length, page, limit, pages: Math.ceil(allGroups.length / limit), groupedBy: 'notificationId' });
}));

module.exports = router;
