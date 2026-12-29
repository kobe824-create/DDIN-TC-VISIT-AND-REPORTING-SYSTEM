const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const { loadServiceEnv } = require('../../shared/env');
loadServiceEnv(__dirname, dotenv);

const express = require('express');
const helmet = require('helmet');
const prisma = require('./utils/prisma');
const router = require('./routes/phoneDistribution');
const integrations = require('./routes/integrations');

const app = express();
const port = Number(process.env.PORT || 3005);
const imageDir = path.resolve(process.env.PHONE_IMAGE_DIR || path.join(__dirname, '..', 'uploads', 'phone-models'));
fs.mkdirSync(imageDir, { recursive: true });

app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({
  limit: '2mb',
  verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); },
}));
app.get('/health', (_req, res) => res.json({ service: 'phone-distribution-service', status: 'ok' }));
app.get('/ready', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ service: 'phone-distribution-service', status: 'ready' });
  } catch (error) {
    console.error('Phone distribution readiness check failed:', error.code || error.name);
    res.status(503).json({ service: 'phone-distribution-service', status: 'not_ready' });
  }
});
app.use('/api/v1/phone-distribution/images', express.static(imageDir, { fallthrough: false, maxAge: '1d', index: false }));
app.use('/api/v1/phone-distribution/integrations/v1', integrations);
app.use('/api/v1/phone-distribution', router);
app.use(async (error, req, res, _next) => {
  if (res.headersSent) return;
  if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Phone model images must be 5 MB or smaller.' });
  if (req.phoneSaleNotificationRecordId) {
    const errorCode = String(error.code || error.name || 'INTERNAL_ERROR');
    const internalMessage = String(error.message || 'Unknown processing error').slice(0, 700);
    await prisma.phoneSaleNotification.update({
      where: { id: req.phoneSaleNotificationRecordId },
      data: { status: 'REJECTED', errorMessage: `Processing failed (${errorCode}): ${internalMessage}`.slice(0, 1000) },
    }).catch((recordError) => {
      console.error('Could not record failed Moola sale notification:', {
        notificationId: req.body?.notificationId,
        attempt: req.body?.attempt,
        errorCode: recordError.code || recordError.name,
      });
    });
  }
  console.error('Phone distribution request failed:', {
    code: error.code || null,
    name: error.name || 'Error',
    message: error.message || 'Unknown error',
    meta: error.meta || null,
  });
  const status = error.status || (error.code === 'P2002' ? 409 : error.code === 'P2003' ? 400 : 500);
  const message = error.status ? error.message : error.code === 'P2002' ? 'A phone, model or account identifier already exists.' : error.code === 'P2003' ? 'A referenced record does not exist.' : 'Phone distribution request failed.';
  return res.status(status).json({ error: message });
});

const server = app.listen(port, () => console.log(`PhoneDistributionService running on port ${port}`));
const shutdown = () => server.close(() => prisma.$disconnect().finally(() => process.exit(0)));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
