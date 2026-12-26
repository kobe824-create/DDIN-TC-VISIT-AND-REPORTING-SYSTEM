const express = require('express');
const { randomUUID } = require('crypto');
const router = express.Router();
const prisma = require('../utils/prisma');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { parseChecklistSchema } = require('../../../shared/checklist');

const CHECKLIST_KEY = 'VISIT_CHECKLIST_SCHEMA';

function checklistQuestions(config) {
  return parseChecklistSchema(config?.value).map((question, index) => ({
    ...question,
    id: question?.id || `question-${index + 1}`,
    order: question?.order || index + 1,
  }));
}

function validateChecklistQuestion(item, order, forcedId) {
  if (!item || typeof item.text !== 'string' || !item.text.trim() || item.text.trim().length > 500
    || !['TEXT', 'YES_NO', 'MULTIPLE_CHOICE', 'MULTI_SELECT', 'NUMBER'].includes(item.type)) {
    return { error: 'Each question needs text (up to 500 characters) and a supported answer type.' };
  }
  const id = forcedId || (typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item.id) ? item.id : randomUUID());
  const section = String(item.section || 'DDIN').toUpperCase();
  if (!['IREMBO', 'DDIN'].includes(section)) return { error: 'Choose either the IREMBO or DDIN report section.' };
  let options = [];
  if (item.type === 'MULTIPLE_CHOICE' || item.type === 'MULTI_SELECT') {
    options = Array.isArray(item.options) ? item.options.map((option) => String(option).trim()).filter(Boolean) : [];
    if (options.length < 2 || options.length > 20 || options.some((option) => option.length > 100)
      || new Set(options.map((option) => option.toLocaleLowerCase())).size !== options.length) {
      return { error: 'Choice questions need 2–20 unique options of up to 100 characters each.' };
    }
  }
  return {
    question: {
      id,
      text: item.text.trim(),
      type: item.type,
      section,
      required: section === 'IREMBO',
      options,
      order: Number.isInteger(item.order) && item.order > 0 ? item.order : order,
    },
  };
}

async function lockChecklist(tx) {
  // Keep Prisma's result deserializer away from PostgreSQL's `void` return type.
  // The advisory lock still executes inside the transaction, while the query
  // returns a regular integer column that Prisma can decode.
  await tx.$queryRaw`SELECT 1::integer AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('VISIT_CHECKLIST_SCHEMA'))) AS checklist_lock`;
}

async function persistChecklist(tx, questions, req, operation, questionId) {
  const value = JSON.stringify(questions);
  const config = await tx.systemConfig.upsert({
    where: { key: CHECKLIST_KEY },
    update: { value, updatedById: req.user.id, updatedAt: new Date() },
    create: { key: CHECKLIST_KEY, value, updatedById: req.user.id },
  });
  await tx.auditLog.create({
    data: {
      userId: req.user.id,
      action: 'UPDATE_CONFIG',
      resourceType: 'SystemConfig',
      details: { key: CHECKLIST_KEY, operation, ...(questionId ? { questionId } : {}) },
      ipAddress: req.ip,
      userAgent: req.get('user-agent'),
    },
  });
  return config;
}

router.get('/system', authenticateToken, async (req, res) => {
  try {
    const configs = await prisma.systemConfig.findMany();
    res.json(configs);
  } catch (error) {
    console.error('System config error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/checklist', authenticateToken, async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    const config = await prisma.systemConfig.findUnique({
      where: { key: CHECKLIST_KEY },
    });
    res.json({ schema: checklistQuestions(config), updatedAt: config?.updatedAt || null });
  } catch (error) {
    console.error('Checklist error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/checklist', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const { schema, expectedUpdatedAt } = req.body;
    const questions = Array.isArray(schema) ? schema : schema?.questions;
    if (!Array.isArray(questions) || questions.length > 50) {
      return res.status(400).json({ error: 'Checklist must contain up to 50 valid questions.' });
    }
    const ids = new Set();
    const normalizedQuestions = [];
    for (const [index, item] of questions.entries()) {
      const normalized = validateChecklistQuestion(item, index + 1);
      if (normalized.error) return res.status(400).json({ error: normalized.error });
      if (ids.has(normalized.question.id)) return res.status(400).json({ error: 'Question IDs must be unique.' });
      ids.add(normalized.question.id);
      normalizedQuestions.push(normalized.question);
    }

    const result = await prisma.$transaction(async (tx) => {
      await lockChecklist(tx);
      const current = await tx.systemConfig.findUnique({ where: { key: CHECKLIST_KEY } });
      if (expectedUpdatedAt !== undefined && (current?.updatedAt?.toISOString() || null) !== expectedUpdatedAt) {
        return { conflict: true, schema: checklistQuestions(current), updatedAt: current?.updatedAt || null };
      }
      const config = await persistChecklist(tx, normalizedQuestions, req, 'REPLACE');
      return { config, schema: normalizedQuestions };
    });
    if (result.conflict) return res.status(409).json({ error: 'Another administrator changed the shared questions. The latest version has been loaded; review it before saving again.', schema: result.schema, updatedAt: result.updatedAt });
    res.json({ schema: result.schema, updatedAt: result.config.updatedAt });
  } catch (error) {
    console.error('Update checklist error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/checklist/questions', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockChecklist(tx);
      const current = await tx.systemConfig.findUnique({ where: { key: CHECKLIST_KEY } });
      const questions = checklistQuestions(current);
      if (questions.length >= 50) return { error: 'Checklist can contain at most 50 questions.' };
      const normalized = validateChecklistQuestion(req.body.question, questions.length + 1);
      if (normalized.error) return normalized;
      if (questions.some((question) => question.id === normalized.question.id)) return { error: 'Question IDs must be unique.' };
      questions.push(normalized.question);
      const config = await persistChecklist(tx, questions, req, 'ADD_QUESTION', normalized.question.id);
      return { schema: questions, updatedAt: config.updatedAt };
    });
    if (result.error) return res.status(400).json({ error: result.error });
    res.status(201).json(result);
  } catch (error) {
    console.error('Add checklist question error:', error);
    res.status(500).json({ error: 'Could not add the visit question.' });
  }
});

router.put('/checklist/questions/:id', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockChecklist(tx);
      const current = await tx.systemConfig.findUnique({ where: { key: CHECKLIST_KEY } });
      const questions = checklistQuestions(current);
      const index = questions.findIndex((question, questionIndex) => (question.id || `question-${questionIndex + 1}`) === req.params.id);
      if (index < 0) return { notFound: true, schema: questions, updatedAt: current?.updatedAt || null };
      const normalized = validateChecklistQuestion(req.body.question, index + 1, req.params.id);
      if (normalized.error) return normalized;
      questions[index] = normalized.question;
      const config = await persistChecklist(tx, questions, req, 'EDIT_QUESTION', req.params.id);
      return { schema: questions, updatedAt: config.updatedAt };
    });
    if (result.error) return res.status(400).json({ error: result.error });
    if (result.notFound) return res.status(404).json({ error: 'This question was removed by another administrator.', schema: result.schema, updatedAt: result.updatedAt });
    res.json(result);
  } catch (error) {
    console.error('Edit checklist question error:', error);
    res.status(500).json({ error: 'Could not update the visit question.' });
  }
});

router.delete('/checklist/questions/:id', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const result = await prisma.$transaction(async (tx) => {
      await lockChecklist(tx);
      const current = await tx.systemConfig.findUnique({ where: { key: CHECKLIST_KEY } });
      const questions = checklistQuestions(current);
      const remaining = questions.filter((question, questionIndex) => (question.id || `question-${questionIndex + 1}`) !== req.params.id);
      if (remaining.length === questions.length) return { notFound: true, schema: questions, updatedAt: current?.updatedAt || null };
      const config = await persistChecklist(tx, remaining, req, 'DELETE_QUESTION', req.params.id);
      return { schema: remaining, updatedAt: config.updatedAt };
    });
    if (result.notFound) return res.status(404).json({ error: 'This question was already removed by another administrator.', schema: result.schema, updatedAt: result.updatedAt });
    res.json(result);
  } catch (error) {
    console.error('Delete checklist question error:', error);
    res.status(500).json({ error: 'Could not delete the visit question.' });
  }
});

router.get('/geofence', authenticateToken, async (req, res) => {
  try {
    const config = await prisma.systemConfig.findUnique({
      where: { key: 'GEOFENCE_RADIUS_METERS' }
    });
    res.json({ radiusMeters: config ? parseInt(config.value) : 100 });
  } catch (error) {
    console.error('Geofence config error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/geofence', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  try {
    const { radiusMeters } = req.body;
    if (!Number.isInteger(radiusMeters) || radiusMeters < 10 || radiusMeters > 5000) {
      return res.status(400).json({ error: 'Radius must be a whole number between 10 and 5,000 metres.' });
    }
    const config = await prisma.systemConfig.upsert({
      where: { key: 'GEOFENCE_RADIUS_METERS' },
      update: { value: radiusMeters.toString(), updatedAt: new Date() },
      create: { key: 'GEOFENCE_RADIUS_METERS', value: radiusMeters.toString() }
    });
    
    await prisma.auditLog.create({
      data: {
        userId: req.user.id,
        action: 'UPDATE_CONFIG',
        resourceType: 'SystemConfig',
        details: { key: 'GEOFENCE_RADIUS_METERS', value: radiusMeters },
        ipAddress: req.ip,
        userAgent: req.get('user-agent')
      }
    });
    
    res.json({ radiusMeters: parseInt(config.value) });
  } catch (error) {
    console.error('Update geofence error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
