const express = require('express');
const crypto = require('crypto');
const prisma = require('../utils/prisma');

const router = express.Router();
const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

function secureEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function verifySalesSignature(req, res, next) {
  const secret = process.env.PHONE_SALES_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Sales webhook integration is not configured.' });
  const timestampHeader = String(req.get('x-phone-timestamp') || '');
  const signatureHeader = String(req.get('x-phone-signature') || '').replace(/^sha256=/i, '');
  const timestamp = /^\d+$/.test(timestampHeader) ? Number(timestampHeader) * 1000 : Date.parse(timestampHeader);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > 5 * 60 * 1000) return res.status(401).json({ error: 'Webhook timestamp is missing, invalid or expired.' });
  const expected = crypto.createHmac('sha256', secret).update(`${timestampHeader}.`).update(req.rawBody || Buffer.alloc(0)).digest('hex');
  if (!secureEqual(signatureHeader.toLowerCase(), expected)) return res.status(401).json({ error: 'Webhook signature is invalid.' });
  return next();
}

function integrationAudit(tx, data) {
  return tx.phoneAuditEvent.create({ data: {
    actorId: data.actorId || null,
    action: data.action,
    resourceType: data.resourceType,
    resourceId: String(data.resourceId),
    ...(data.before !== undefined ? { before: data.before } : {}),
    ...(data.after !== undefined ? { after: data.after } : {}),
    ...(data.context !== undefined ? { context: data.context } : {}),
  } });
}

router.post('/sales', verifySalesSignature, wrap(async (req, res) => {
  const eventId = String(req.body.eventId || '').trim();
  const serialNumber = String(req.body.serialNumber || '').trim().replace(/\s+/g, '').toUpperCase();
  const imei = String(req.body.imei || '').trim().replace(/\s+/g, '').toUpperCase();
  const saleReference = String(req.body.saleReference || '').trim().slice(0, 180) || null;
  const soldAt = req.body.soldAt ? new Date(req.body.soldAt) : null;
  const sellerType = String(req.body.seller?.type || '').toUpperCase();
  const sellerId = String(req.body.seller?.id || '').trim();
  if (!eventId || eventId.length > 180 || (!serialNumber && !imei) || !soldAt || Number.isNaN(soldAt.getTime()) || !['AGENT', 'USER'].includes(sellerType) || !sellerId) {
    return res.status(400).json({ error: 'eventId, phone identifier, soldAt and seller { type, id } are required.' });
  }

  const duplicate = await prisma.phoneSaleEvent.findUnique({ where: { externalEventId: eventId }, select: { id: true, phoneId: true, saleReference: true } });
  if (duplicate) {
    const repeatedPhone = await prisma.phone.findUnique({ where: { id: duplicate.phoneId }, select: { serialNumber: true, imei: true } });
    if ((serialNumber && repeatedPhone?.serialNumber !== serialNumber && repeatedPhone?.imei !== serialNumber) || (imei && repeatedPhone?.imei !== imei && repeatedPhone?.imei2 !== imei)) return res.status(409).json({ error: 'This eventId was already used for a different phone.' });
    return res.json({ accepted: true, duplicate: true, eventId, phoneId: duplicate.phoneId });
  }

  const identifiers = [serialNumber, imei].filter(Boolean);
  const phone = await prisma.phone.findFirst({ where: { OR: [
    ...(serialNumber ? [{ serialNumber }, { imei: serialNumber }, { imei2: serialNumber }] : []),
    ...(imei ? [{ imei }, { imei2: imei }, { serialNumber: imei }] : []),
  ] }, include: { model: { select: { brand: true, name: true } }, holderUser: { select: { id: true, role: true } }, holderAgent: { select: { id: true } } } });
  if (!phone) return res.status(404).json({ error: 'No phone matches the supplied identifier.' });
  if (req.body.model) {
    const reportedModel = typeof req.body.model === 'string'
      ? req.body.model.trim().toLowerCase()
      : `${String(req.body.model.brand || '').trim()} ${String(req.body.model.name || '').trim()}`.trim().toLowerCase();
    const registeredModel = `${phone.model.brand} ${phone.model.name}`.trim().toLowerCase();
    if (reportedModel && reportedModel !== registeredModel) return res.status(409).json({ error: 'The reported phone model does not match the registered inventory model.' });
  }
  if (phone.status !== 'ASSIGNED' || phone.pendingTransferId) return res.status(409).json({ error: 'Only an assigned phone without a pending transfer can be reported sold.' });
  const sellerMatches = sellerType === 'AGENT'
    ? phone.holderAgentId === sellerId
    : phone.holderUserId === sellerId && ['TC', 'PHONE_CHAMPION', 'CHAMPION'].includes(phone.holderUser?.role);
  if (!sellerMatches) return res.status(409).json({ error: 'The sale seller does not match the phone’s current holder.' });

  try {
    const sale = await prisma.$transaction(async (tx) => {
      const claimed = await tx.phone.updateMany({ where: { id: phone.id, status: 'ASSIGNED', pendingTransferId: null, holderUserId: phone.holderUserId, holderAgentId: phone.holderAgentId }, data: { status: 'SOLD', holderUserId: null, holderAgentId: null } });
      if (claimed.count !== 1) {
        const conflict = new Error('Phone holder changed before the sale event could be applied.');
        conflict.status = 409;
        throw conflict;
      }
      const event = await tx.phoneSaleEvent.create({ data: {
        externalEventId: eventId,
        phoneId: phone.id,
        sellerUserId: sellerType === 'USER' ? sellerId : null,
        sellerAgentId: sellerType === 'AGENT' ? sellerId : null,
        saleReference,
        soldAt,
        rawPayload: req.body,
      } });
      await tx.phoneMovement.create({ data: {
        phoneId: phone.id,
        action: 'SOLD_EXTERNALLY',
        fromUserId: phone.holderUserId,
        fromAgentId: phone.holderAgentId,
        actorId: sellerType === 'USER' ? sellerId : null,
        previousStatus: 'ASSIGNED',
        newStatus: 'SOLD',
        notes: saleReference,
      } });
      await integrationAudit(tx, { actorId: sellerType === 'USER' ? sellerId : null, action: 'PHONE_SOLD_EXTERNALLY', resourceType: 'Phone', resourceId: phone.id, before: { status: phone.status, holderUserId: phone.holderUserId, holderAgentId: phone.holderAgentId }, after: { status: 'SOLD' }, context: { eventId, saleReference, sellerType, sellerId, soldAt: soldAt.toISOString() } });
      return event;
    }, { maxWait: 10000, timeout: 30000 });
    return res.status(201).json({ accepted: true, duplicate: false, eventId, phoneId: sale.phoneId });
  } catch (error) {
    if (error.code === 'P2002') {
      const existing = await prisma.phoneSaleEvent.findUnique({ where: { externalEventId: eventId }, select: { id: true, phoneId: true } });
      if (existing?.phoneId === phone.id) return res.json({ accepted: true, duplicate: true, eventId, phoneId: phone.id });
      return res.status(409).json({ error: 'This phone has already been reported sold or the eventId was reused.' });
    }
    throw error;
  }
}));

router.get('/agent-stock', wrap(async (req, res) => {
  const expected = process.env.PHONE_STOCK_API_TOKEN;
  const supplied = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!expected) return res.status(503).json({ error: 'Stock query integration is not configured.' });
  if (!secureEqual(supplied, expected)) return res.status(401).json({ error: 'Invalid integration credentials.' });
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 100) : 50;
  const search = String(req.query.search || '').trim().slice(0, 100);
  const agentId = String(req.query.agentId || '').trim();
  const where = { status: 'ASSIGNED', holderAgentId: { not: null }, holderAgent: { is: { status: 'ACTIVE', isDemo: false } } };
  if (agentId) where.holderAgentId = agentId;
  if (search) where.holderAgent = { is: { status: 'ACTIVE', isDemo: false, OR: [{ agentId: { contains: search, mode: 'insensitive' } }, { name: { contains: search, mode: 'insensitive' } }] } };
  const [total, rows, grouped] = await Promise.all([
    prisma.phone.count({ where }),
    prisma.phone.findMany({ where, orderBy: [{ holderAgentId: 'asc' }, { createdAt: 'asc' }], skip: (page - 1) * limit, take: limit, include: { model: { select: { brand: true, name: true } }, holderAgent: { select: { id: true, agentId: true, name: true, phoneNumber: true } }, movements: { where: { action: 'DISTRIBUTED_TO_AGENT' }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } } } }),
    prisma.phone.groupBy({ by: ['holderAgentId'], where, _count: { _all: true } }),
  ]);
  const groupAgentIds = grouped.map((item) => item.holderAgentId).filter(Boolean);
  const groupAgents = groupAgentIds.length ? await prisma.agent.findMany({ where: { id: { in: groupAgentIds } }, select: { id: true, agentId: true, name: true } }) : [];
  const agentById = new Map(groupAgents.map((agent) => [agent.id, agent]));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ apiVersion: 'v1', data: rows.map((phone) => ({
    phoneId: phone.id,
    serialNumber: phone.serialNumber,
    imei: phone.imei,
    imei2: phone.imei2,
    model: phone.model,
    status: phone.status,
    assignedTo: { type: 'AGENT', id: phone.holderAgent.id, agentId: phone.holderAgent.agentId, name: phone.holderAgent.name, phoneNumber: phone.holderAgent.phoneNumber },
    receivedAt: phone.receivedAt,
    assignedAt: phone.movements[0]?.createdAt || null,
  })), agents: grouped.map((item) => ({ ...agentById.get(item.holderAgentId), phoneCount: item._count._all })), page, limit, total, pages: Math.ceil(total / limit) });
}));

module.exports = router;
