const jwt = require('jsonwebtoken');
const prisma = require('../utils/prisma');

async function authenticateToken(req, res, next) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token) return res.status(401).json({ error: 'Authentication required.' });

  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return res.status(403).json({ error: 'Invalid or expired token.' });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: payload.id },
      select: { id: true, username: true, role: true, isActive: true, tokenVersion: true, mustChangePassword: true, passwordResetExpiresAt: true },
    });
    if (!user || !user.isActive || Number(payload.tokenVersion ?? 0) !== user.tokenVersion) return res.status(403).json({ error: 'Invalid or expired token.' });
    if (user.mustChangePassword) return res.status(403).json({ error: 'Password change required.' });
    req.user = { id: user.id, username: user.username, role: user.role };
    return next();
  } catch (error) {
    console.error('Phone distribution authentication failed:', error.code || error.name);
    return res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
  }
}

async function requirePhoneDistributionAccess(req, res, next) {
  if (!['ADMIN', 'TC', 'PHONE_CHAMPION'].includes(req.user?.role)) return res.status(403).json({ error: 'Phone distribution access is not enabled for this account.' });
  try {
    if (req.user.role === 'TC') {
      const assignments = await prisma.tcTerritoryAssignment.findMany({ where: { tcId: req.user.id, isActive: true }, select: { territoryId: true } });
      req.phoneTerritoryIds = assignments.map((item) => item.territoryId);
      if (!req.phoneTerritoryIds.length) return res.status(403).json({ error: 'No active territory is assigned to this TC.' });
    }
    if (req.user.role === 'PHONE_CHAMPION') {
      const assignment = await prisma.phoneChampionAssignment.findFirst({
        where: { championId: req.user.id, isActive: true },
        select: { tcId: true, territoryId: true, territory: { select: { id: true, name: true, type: true } } },
      });
      if (!assignment) return res.status(403).json({ error: 'This Champion has no active phone distribution assignment.' });
      req.phoneChampionAssignment = assignment;
    }
    return next();
  } catch (error) {
    console.error('Phone distribution access check failed:', error.code || error.name);
    return res.status(503).json({ error: 'Could not verify phone distribution access.' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.user?.role)
    ? next()
    : res.status(403).json({ error: 'Insufficient permissions.' });
}

module.exports = { authenticateToken, requirePhoneDistributionAccess, requireRole };
