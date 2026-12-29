const express = require('express');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const prisma = require('../utils/prisma');
const { resolveDdinAgentId } = require('../utils/ddinAgentDirectory');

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

async function saleEventMatchesNotification(db, previousSale, { phoneId, agentId, saleId, imei }) {
  if (!previousSale || previousSale.phoneId !== phoneId) return false;
  if (previousSale.sellerMoolaAgentId) return previousSale.sellerMoolaAgentId === agentId;
  if (!previousSale.sellerUserId) return false;

  // A TC-held sale has exactly one seller in PhoneSaleEvent (the TC account).
  // Confirm the partner-side identity through the persisted notification row.
  const matchingNotification = await db.phoneSaleNotification.findFirst({
    where: { saleId, imei, agentId, status: { in: ['PROCESSED', 'DUPLICATE'] } },
    select: { id: true },
  });
  return Boolean(matchingNotification);
}

function normalizeAgentName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase();
}

function normalizeAgentPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('250')) digits = digits.slice(3);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

async function matchLegacyMoolaHolder(phone, moolaAgent, directoryAgent, notificationName) {
  const localHolder = phone.holderAgent;
  if (!localHolder || phone.holderUserId || phone.holderMoolaAgentId || !phone.holderAgentId) return null;
  if (localHolder.status !== 'ACTIVE' || localHolder.isOnHold || moolaAgent?.isOnHold) return null;

  const directoryName = normalizeAgentName(directoryAgent?.name);
  const eventName = normalizeAgentName(notificationName);
  if (!directoryName || directoryName !== eventName) return null;

  const localName = normalizeAgentName(localHolder.name);
  const externalPhone = normalizeAgentPhone(moolaAgent?.phoneNumber || directoryAgent?.phoneNumber || directoryAgent?.phone || directoryAgent?.msisdn);
  const localPhone = normalizeAgentPhone(localHolder.phoneNumber);
  if (externalPhone && localPhone && externalPhone === localPhone) {
    return { matchedBy: 'verified-agent-id-and-phone' };
  }

  // Older stock rows point at the local Agent table. DDIN's ID lookup endpoint
  // only returns { id, name }, so use the ID-verified notification name to
  // bridge a unique active local profile. Location is deliberately excluded:
  // relocation updates can make a correct holder's saved territory stale.
  const acceptedNames = new Set([directoryName, eventName, normalizeAgentName(moolaAgent?.name)].filter(Boolean));
  if (!localName || !acceptedNames.has(localName)) return null;
  const sameNameAgents = await prisma.agent.findMany({
    where: { status: 'ACTIVE', name: { equals: localHolder.name, mode: 'insensitive' } },
    select: { id: true, name: true },
  });
  const normalizedMatches = sameNameAgents.filter((candidate) => normalizeAgentName(candidate.name) === localName);
  if (normalizedMatches.length === 1 && normalizedMatches[0].id === localHolder.id) {
    return { matchedBy: 'verified-agent-id-and-unique-active-name' };
  }
  return null;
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
  ] }, include: { model: { select: { brand: true, name: true } }, holderUser: { select: { id: true, role: true } }, holderMoolaAgent: { select: { externalAgentId: true, loginName: true } } } });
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
    ? phone.holderMoolaAgentId === sellerId
    : phone.holderUserId === sellerId && ['TC', 'PHONE_CHAMPION', 'CHAMPION'].includes(phone.holderUser?.role);
  if (!sellerMatches) return res.status(409).json({ error: 'The sale seller does not match the phone’s current holder.' });

  try {
    const sale = await prisma.$transaction(async (tx) => {
      const claimed = await tx.phone.updateMany({ where: { id: phone.id, status: 'ASSIGNED', pendingTransferId: null, holderUserId: phone.holderUserId, holderAgentId: phone.holderAgentId, holderMoolaAgentId: phone.holderMoolaAgentId }, data: { status: 'SOLD', holderUserId: null, holderAgentId: null, holderMoolaAgentId: null } });
      if (claimed.count !== 1) {
        const conflict = new Error('Phone holder changed before the sale event could be applied.');
        conflict.status = 409;
        throw conflict;
      }
      const event = await tx.phoneSaleEvent.create({ data: {
        externalEventId: eventId,
        phoneId: phone.id,
        sellerUserId: sellerType === 'USER' ? sellerId : null,
        sellerMoolaAgentId: sellerType === 'AGENT' ? sellerId : null,
        saleReference,
        soldAt,
        rawPayload: req.body,
      } });
      await tx.phoneMovement.create({ data: {
        phoneId: phone.id,
        action: 'SOLD_EXTERNALLY',
        fromUserId: phone.holderUserId,
        fromAgentId: phone.holderAgentId,
        fromMoolaAgentId: phone.holderMoolaAgentId,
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

router.post('/sale-notifications', verifySalesSignature, wrap(async (req, res) => {
  const payload = req.body || {};
  const notificationId = String(payload.notificationId ?? '').trim();
  const attempt = Number(payload.attempt);
  const agent = payload.agent || {};
  const customer = payload.customer || {};
  const sale = payload.sale || {};
  const reportedAgentId = String(agent.id ?? agent.agentId ?? '').trim();
  const explicitAgentCode = String(agent.agentCode ?? agent.code ?? '').trim();
  const agentCode = explicitAgentCode || reportedAgentId;
  const agentName = String(agent.name ?? '').trim();
  const agentUsername = String(agent.username ?? '').trim();
  const customerFirstName = String(customer.firstName ?? '').trim();
  const customerLastName = String(customer.lastName ?? '').trim();
  const customerMsisdn = String(customer.msisdn ?? '').trim();
  const saleId = String(sale.id ?? '').trim();
  const onboardDate = sale.onboardDate ? new Date(sale.onboardDate) : null;
  const deviceName = String(sale.deviceName ?? '').trim();
  const imei = String(sale.imei ?? '').trim().replace(/\s+/g, '');
  const loanTitle = String(sale.loanTitle ?? '').trim();
  const downPayment = Number(sale.downPayment);
  const loanAmount = Number(sale.loanAmount);
  const storeName = String(sale.storeName ?? '').trim();
  const storeAddress = String(sale.storeAddress ?? '').trim();
  const repName = String(sale.repName ?? '').trim();
  const textFields = [notificationId, agentCode, agentName, agentUsername, customerFirstName, customerLastName, customerMsisdn, saleId, deviceName, imei, loanTitle, storeName, storeAddress, repName];
  if (textFields.some((value) => !value) || reportedAgentId.length > 180 || notificationId.length > 180 || agentCode.length > 180 || agentName.length > 200 || agentUsername.length > 180 || customerFirstName.length > 160 || customerLastName.length > 160 || customerMsisdn.length > 60 || saleId.length > 160 || deviceName.length > 180 || !/^\d{15}$/.test(imei) || loanTitle.length > 180 || storeName.length > 180 || storeAddress.length > 500 || repName.length > 200) {
    return res.status(400).json({ error: 'Provide all notification, agent, customer and sale fields with valid lengths; sale.imei must contain 15 digits.' });
  }
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !onboardDate || Number.isNaN(onboardDate.getTime()) || sale.downPayment === undefined || sale.downPayment === null || sale.downPayment === '' || !Number.isFinite(downPayment) || downPayment < 0 || sale.loanAmount === undefined || sale.loanAmount === null || sale.loanAmount === '' || !Number.isFinite(loanAmount) || loanAmount < 0 || downPayment > 999999999999.99 || loanAmount > 999999999999.99) {
    return res.status(400).json({ error: 'attempt must be a positive integer, sale.onboardDate must be valid, and sale amounts must be non-negative numbers.' });
  }

  const priorAttempt = await prisma.phoneSaleNotification.findUnique({ where: { notificationId_attempt: { notificationId, attempt } } });
  if (priorAttempt) {
    if (!['REJECTED', 'RECEIVED'].includes(priorAttempt.status)) {
      return res.json({ accepted: priorAttempt.status === 'PROCESSED' || priorAttempt.status === 'DUPLICATE', duplicate: true, notificationId, attempt, phoneId: priorAttempt.phoneId, status: priorAttempt.status });
    }
    if (!isDeepStrictEqual(priorAttempt.rawPayload, payload)) {
      return res.status(409).json({ accepted: false, duplicate: true, notificationId, attempt, status: priorAttempt.status, error: 'This attempt was already received with different details. Send corrected details using the next attempt number.' });
    }
  }

  let agentId = null;
  let resolution;
  try {
    resolution = await resolveDdinAgentId({ agentId: reportedAgentId, agentCode: explicitAgentCode, agentName, agentUsername });
    agentId = resolution.id;
  } catch (error) {
    console.error('DDIN sale agent lookup failed:', error.name || 'Error');
    return res.status(503).json({ accepted: false, duplicate: false, notificationId, attempt, status: 'RETRY', error: 'Could not verify the agent against the DDIN agent list. Retry this notification shortly.' });
  }

  let notification = priorAttempt;
  if (!agentId) {
    const rejectedData = { agentId: null, agentCode, agentName, agentUsername, status: 'REJECTED', errorMessage: resolution.reason.slice(0, 1000), rawPayload: payload };
    if (notification) {
      await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: rejectedData });
    } else {
      notification = await prisma.phoneSaleNotification.create({ data: {
        notificationId, attempt, ...rejectedData, customerFirstName, customerLastName, customerMsisdn,
        saleId, onboardDate, deviceName, imei, loanTitle, downPayment: downPayment.toFixed(2), loanAmount: loanAmount.toFixed(2),
        storeName, storeAddress, repName,
      } });
    }
    return res.status(422).json({ accepted: false, duplicate: false, notificationId, attempt, status: 'REJECTED', error: resolution.reason });
  }

  // The partner's `agent.id` is the DDIN ID. Bind it to the accompanying name
  // before using it to reconcile a legacy local Agent holder.
  if (normalizeAgentName(resolution.agent?.name) !== normalizeAgentName(agentName)) {
    const message = 'The supplied agent ID and agent name do not identify the same DDIN agent.';
    const rejectedData = { agentId, agentCode, agentName, agentUsername, status: 'REJECTED', errorMessage: message, rawPayload: payload };
    if (notification) await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: rejectedData });
    else await prisma.phoneSaleNotification.create({ data: {
      notificationId, attempt, ...rejectedData, customerFirstName, customerLastName, customerMsisdn,
      saleId, onboardDate, deviceName, imei, loanTitle, downPayment: downPayment.toFixed(2), loanAmount: loanAmount.toFixed(2),
      storeName, storeAddress, repName,
    } });
    return res.status(422).json({ accepted: false, duplicate: false, notificationId, attempt, status: 'REJECTED', error: message });
  }

  const notificationData = {
    agentId, agentCode, agentName, agentUsername, customerFirstName, customerLastName, customerMsisdn,
    saleId, onboardDate, deviceName, imei, loanTitle, downPayment: downPayment.toFixed(2), loanAmount: loanAmount.toFixed(2),
    storeName, storeAddress, repName, rawPayload: payload, status: 'RECEIVED', errorMessage: null, phoneId: null, processedAt: null,
  };
  try {
    notification = notification
      ? await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: notificationData })
      : await prisma.phoneSaleNotification.create({ data: { notificationId, attempt, ...notificationData } });
  } catch (error) {
    if (error.code === 'P2002') {
      const duplicateAttempt = await prisma.phoneSaleNotification.findUnique({ where: { notificationId_attempt: { notificationId, attempt } } });
      if (duplicateAttempt) return res.json({ accepted: duplicateAttempt.status === 'PROCESSED' || duplicateAttempt.status === 'DUPLICATE', duplicate: true, notificationId, attempt, phoneId: duplicateAttempt.phoneId, status: duplicateAttempt.status });
    }
    throw error;
  }
  req.phoneSaleNotificationRecordId = notification.id;

  const earlierAttempt = await prisma.phoneSaleNotification.findFirst({
    where: { notificationId, NOT: { id: notification.id } },
    orderBy: { attempt: 'desc' },
    select: { saleId: true, imei: true, agentId: true, agentCode: true, agentName: true, agentUsername: true },
  });
  let earlierAgentId = null;
  if (earlierAttempt) {
    try {
      earlierAgentId = (await resolveDdinAgentId({ agentId: earlierAttempt.agentId, agentCode: earlierAttempt.agentCode, agentName: earlierAttempt.agentName, agentUsername: earlierAttempt.agentUsername })).id;
    } catch {
      earlierAgentId = null;
    }
  }
  const sameLegacyAgent = earlierAttempt && earlierAttempt.agentCode === agentCode
    && earlierAttempt.agentName.trim().toLocaleLowerCase().replace(/\s+/g, ' ') === agentName.toLocaleLowerCase().replace(/\s+/g, ' ');
  if (earlierAttempt && (earlierAttempt.saleId !== saleId || earlierAttempt.imei !== imei || (earlierAgentId ? earlierAgentId !== agentId : !sameLegacyAgent))) {
    await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'REJECTED', errorMessage: 'A retry must preserve the original notification, agent and phone details.' } });
    return res.status(409).json({ accepted: false, duplicate: false, notificationId, attempt, status: 'REJECTED', error: 'A retry must preserve the original notification, agent and phone details.' });
  }

  const reject = async (status, message) => {
    await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'REJECTED', errorMessage: message.slice(0, 1000) } });
    return res.status(status).json({ accepted: false, duplicate: false, notificationId, attempt, status: 'REJECTED', error: message });
  };
  const phone = await prisma.phone.findFirst({ where: { OR: [{ imei }, { imei2: imei }] }, select: {
    id: true, status: true, pendingTransferId: true, holderUserId: true, holderAgentId: true, holderMoolaAgentId: true,
    holderUser: { select: { id: true, role: true, firstName: true, lastName: true, username: true, phoneNumber: true, isActive: true } },
    holderAgent: { select: { id: true, agentId: true, name: true, phoneNumber: true, status: true, isOnHold: true, territory: { select: { name: true } }, sector: { select: { name: true } } } },
  } });
  if (!phone) return reject(404, 'No registered phone matches sale.imei.');
  const externalEventId = `moola-sale:${saleId}`;
  const previousSale = await prisma.phoneSaleEvent.findUnique({ where: { externalEventId }, select: { phoneId: true, sellerUserId: true, sellerMoolaAgentId: true } });
  if (previousSale) {
    if (!(await saleEventMatchesNotification(prisma, previousSale, { phoneId: phone.id, agentId, saleId, imei }))) return reject(409, 'This sale ID was already used for a different phone or seller.');
    await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'DUPLICATE', phoneId: phone.id, processedAt: new Date() } });
    return res.json({ accepted: true, duplicate: true, notificationId, attempt, phoneId: phone.id, status: 'DUPLICATE' });
  }
  const moolaAgent = await prisma.phoneMoolaAgent.findUnique({ where: { externalAgentId: agentId }, select: { name: true, phoneNumber: true, district: true, sector: true, isOnHold: true } });
  const directMoolaHolder = phone.holderMoolaAgentId === agentId && !phone.holderUserId && !phone.holderAgentId;
  const legacyMatch = directMoolaHolder ? null : await matchLegacyMoolaHolder(phone, moolaAgent, resolution.agent, agentName);
  // The integration notification identifies the seller in the partner's system,
  // while local inventory records the stock holder. TCs and Champions can also
  // sell from their own account, so preserve that local seller identity when
  // the signed notification consumes a phone they currently hold.
  const accountSellerMatch = phone.holderUserId && phone.holderUser?.id === phone.holderUserId
    && ['TC', 'PHONE_CHAMPION', 'CHAMPION'].includes(phone.holderUser.role)
    ? { id: phone.holderUserId, role: phone.holderUser.role, matchedBy: 'current-stock-holder-account' }
    : null;
  if (phone.status !== 'ASSIGNED') return reject(409, `This phone is ${String(phone.status || 'not assigned').toLowerCase()} and cannot be recorded as a new sale.`);
  if (phone.pendingTransferId) return reject(409, 'This phone has a pending stock transfer. Cancel or resolve the transfer, then retry the same notification attempt.');
  const holderMatchedBy = directMoolaHolder
    ? 'moola-plus-id'
    : legacyMatch?.matchedBy || 'partner-confirmed-sale-reconciled-from-current-stock-holder';
  try {
    const result = await prisma.$transaction(async (tx) => {
      const previousSale = await tx.phoneSaleEvent.findUnique({ where: { externalEventId }, select: { phoneId: true, sellerUserId: true, sellerMoolaAgentId: true } });
      if (previousSale) {
        if (!(await saleEventMatchesNotification(tx, previousSale, { phoneId: phone.id, agentId, saleId, imei }))) {
          await tx.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'REJECTED', errorMessage: 'This sale ID was already used for a different phone or seller.' } });
          return { conflict: true };
        }
        await tx.phoneSaleNotification.updateMany({
          where: { notificationId, id: { not: notification.id }, status: 'RECEIVED' },
          data: { status: 'REJECTED', errorMessage: `Superseded by completed attempt ${attempt}.` },
        });
        await tx.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'DUPLICATE', phoneId: phone.id, processedAt: new Date() } });
        return { duplicate: true };
      }
      const claimed = await tx.phone.updateMany({ where: { id: phone.id, status: 'ASSIGNED', pendingTransferId: null, holderUserId: phone.holderUserId, holderAgentId: phone.holderAgentId, holderMoolaAgentId: phone.holderMoolaAgentId }, data: { status: 'SOLD', holderUserId: null, holderAgentId: null, holderMoolaAgentId: null } });
      if (claimed.count !== 1) throw Object.assign(new Error('The phone assignment changed while this sale was being processed.'), { status: 409 });
      if (!accountSellerMatch) {
        await tx.phoneMoolaAgent.upsert({
          where: { externalAgentId: agentId },
          create: { externalAgentId: agentId, name: resolution.agent.name || agentName, loginName: agentUsername || agentId },
          update: {},
        });
      }
      await tx.phoneSaleEvent.create({ data: { externalEventId, phoneId: phone.id, sellerUserId: accountSellerMatch?.id || null, sellerMoolaAgentId: accountSellerMatch ? null : agentId, saleReference: saleId, soldAt: onboardDate, rawPayload: payload } });
      await tx.phoneMovement.create({ data: { phoneId: phone.id, action: 'SOLD_EXTERNALLY', fromUserId: phone.holderUserId, fromAgentId: phone.holderAgentId, fromMoolaAgentId: phone.holderMoolaAgentId, actorId: accountSellerMatch?.id || null, previousStatus: 'ASSIGNED', newStatus: 'SOLD', notes: `Sale ${saleId}` } });
      await integrationAudit(tx, { actorId: accountSellerMatch?.id || null, action: 'MOOLA_PLUS_PHONE_SOLD', resourceType: 'Phone', resourceId: phone.id, before: { status: 'ASSIGNED', holderUserId: phone.holderUserId, holderAgentId: phone.holderAgentId, holderMoolaAgentId: phone.holderMoolaAgentId }, after: { status: 'SOLD', holderUserId: null, holderAgentId: null, holderMoolaAgentId: null }, context: { notificationId, attempt, saleId, agentId, agentCode, agentUsername, agentLookupMatchedBy: resolution.matchedBy, holderMatchedBy, sellerUserId: accountSellerMatch?.id || null, sellerUserRole: accountSellerMatch?.role || null, sellerUserMatchedBy: accountSellerMatch?.matchedBy || null, customerMsisdn, deviceName, loanTitle, downPayment, loanAmount, storeName } });
      await tx.phoneSaleNotification.updateMany({
        where: { notificationId, id: { not: notification.id }, status: 'RECEIVED' },
        data: { status: 'REJECTED', errorMessage: `Superseded by completed attempt ${attempt}.` },
      });
      await tx.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'PROCESSED', phoneId: phone.id, processedAt: new Date() } });
      return { processed: true };
    }, { maxWait: 10000, timeout: 30000 });
    if (result.conflict) return reject(409, 'This sale ID was already used for a different phone.');
    if (result.duplicate) return res.json({ accepted: true, duplicate: true, notificationId, attempt, phoneId: phone.id, status: 'DUPLICATE' });
    return res.status(201).json({ accepted: true, duplicate: false, notificationId, attempt, phoneId: phone.id, status: 'PROCESSED' });
  } catch (error) {
    if (error.code === 'P2002') {
      const existing = await prisma.phoneSaleEvent.findUnique({ where: { externalEventId }, select: { phoneId: true, sellerUserId: true, sellerMoolaAgentId: true } });
      if (await saleEventMatchesNotification(prisma, existing, { phoneId: phone.id, agentId, saleId, imei })) {
        await prisma.phoneSaleNotification.update({ where: { id: notification.id }, data: { status: 'DUPLICATE', phoneId: phone.id, processedAt: new Date() } });
        return res.json({ accepted: true, duplicate: true, notificationId, attempt, phoneId: phone.id, status: 'DUPLICATE' });
      }
      return reject(409, 'This sale ID has already been recorded.');
    }
    if (error.status === 409) return reject(409, error.message);
    const errorCode = String(error.code || error.name || 'INTERNAL_ERROR');
    const internalMessage = String(error.message || 'Unknown processing error').slice(0, 700);
    console.error('Moola sale notification processing failed:', {
      notificationId,
      attempt,
      saleId,
      agentId,
      phoneId: phone.id,
      errorCode,
      errorMessage: internalMessage,
      databaseMeta: error.meta || null,
    });
    await prisma.phoneSaleNotification.update({
      where: { id: notification.id },
      data: {
        status: 'REJECTED',
        errorMessage: `Processing failed (${errorCode}): ${internalMessage}`.slice(0, 1000),
      },
    }).catch((recordError) => {
      console.error('Could not record failed Moola sale notification:', {
        notificationId, attempt, errorCode: recordError.code || recordError.name,
      });
    });
    return res.status(500).json({
      accepted: false,
      duplicate: false,
      notificationId,
      attempt,
      status: 'RETRY',
      error: 'Phone sale could not be applied. This attempt can be safely retried with the same payload.',
    });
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
  const where = { status: 'ASSIGNED', holderMoolaAgentId: { not: null }, holderMoolaAgent: { is: { isOnHold: false } } };
  if (agentId) where.holderMoolaAgentId = agentId;
  if (search) where.holderMoolaAgent = { is: { isOnHold: false, OR: [{ loginName: { contains: search, mode: 'insensitive' } }, { name: { contains: search, mode: 'insensitive' } }] } };
  const [total, rows, grouped] = await Promise.all([
    prisma.phone.count({ where }),
    prisma.phone.findMany({ where, orderBy: [{ holderMoolaAgentId: 'asc' }, { createdAt: 'asc' }], skip: (page - 1) * limit, take: limit, include: { model: { select: { brand: true, name: true } }, holderMoolaAgent: { select: { externalAgentId: true, loginName: true, name: true, phoneNumber: true } }, movements: { where: { action: 'DISTRIBUTED_TO_MOOLA_PLUS_AGENT' }, orderBy: { createdAt: 'desc' }, take: 1, select: { createdAt: true } } } }),
    prisma.phone.groupBy({ by: ['holderMoolaAgentId'], where, _count: { _all: true } }),
  ]);
  const groupAgentIds = grouped.map((item) => item.holderMoolaAgentId).filter(Boolean);
  const groupAgents = groupAgentIds.length ? await prisma.phoneMoolaAgent.findMany({ where: { externalAgentId: { in: groupAgentIds } }, select: { externalAgentId: true, loginName: true, name: true } }) : [];
  const agentById = new Map(groupAgents.map((agent) => [agent.externalAgentId, agent]));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ apiVersion: 'v1', data: rows.map((phone) => ({
    phoneId: phone.id,
    serialNumber: phone.serialNumber,
    imei: phone.imei,
    imei2: phone.imei2,
    model: phone.model,
    status: phone.status,
    assignedTo: { type: 'MOOLA_PLUS_AGENT', id: phone.holderMoolaAgent.externalAgentId, agentId: phone.holderMoolaAgent.loginName, name: phone.holderMoolaAgent.name, phoneNumber: phone.holderMoolaAgent.phoneNumber },
    receivedAt: phone.receivedAt,
    assignedAt: phone.movements[0]?.createdAt || null,
  })), agents: grouped.map((item) => ({ ...agentById.get(item.holderMoolaAgentId), phoneCount: item._count._all })), page, limit, total, pages: Math.ceil(total / limit) });
}));

module.exports = router;
