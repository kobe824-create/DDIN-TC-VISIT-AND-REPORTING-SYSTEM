const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const prisma = require('../utils/prisma');
const { logAction } = require('../utils/auditLog');
const { authenticateToken, requireRole } = require('../middleware/auth');
const { encryptPii } = require('../../../shared/pii');
const { sendAccountSetupEmail } = require('../../../shared/onboarding-email');

router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Enter your username and password.' });
    }
    if (!process.env.JWT_SECRET || !process.env.JWT_REFRESH_SECRET) {
      console.error('Login unavailable: JWT signing secrets are not configured.');
      return res.status(503).json({ error: 'Sign-in is temporarily unavailable. Please contact an administrator.' });
    }
    const identifier = String(username || '').trim();
    const user = await prisma.user.findFirst({ where: { OR: [{ username: identifier }, { email: { equals: identifier, mode: 'insensitive' } }] } });
    
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    
    if (!user.isActive) {
      return res.status(403).json({ error: 'Account deactivated' });
    }
    if (user.mustChangePassword && user.passwordResetExpiresAt && user.passwordResetExpiresAt <= new Date()) {
      return res.status(403).json({ error: 'Temporary password expired. Contact an administrator for a new reset.' });
    }

    const assignments = user.role === 'TC' ? await prisma.tcTerritoryAssignment.findMany({
      where: { tcId: user.id, isActive: true },
      include: { territory: true }
    }) : [];

    const tokenPayload = {
      id: user.id,
      username: user.username,
      role: user.role,
      tokenVersion: user.tokenVersion,
      mustChangePassword: user.mustChangePassword,
    };
    const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: '1d' });
    const refreshToken = jwt.sign({ id: user.id, tokenVersion: user.tokenVersion }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });

    // This timestamp is useful telemetry, but a stale optional column must not
    // prevent an otherwise valid user from signing in.
    try {
      await prisma.user.update({ where: { id: user.id }, data: { lastLogin: new Date() } });
    } catch (error) {
      console.error('Could not update last-login timestamp:', error.code || error.name);
    }

    await logAction(user.id, 'LOGIN', 'User', user.id, null, req);

    res.json({
      token,
      refreshToken,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        phoneNumber: user.phoneNumber,
        role: user.role,
        firstName: user.firstName,
        lastName: user.lastName,
        mustChangePassword: user.mustChangePassword,
        passwordResetExpiresAt: user.passwordResetExpiresAt,
        assignedTerritories: assignments.map(a => ({
          id: a.territory.id,
          name: a.territory.name
        }))
      }
    });
  } catch (error) {
    const errorCode = error.code || error.errorCode;
    const databaseUnavailable = error.name === 'PrismaClientInitializationError'
      || ['P1001', 'P1002', 'P2024'].includes(errorCode);
    console.error('Login error:', { name: error.name, code: errorCode, message: error.message });
    res.status(databaseUnavailable ? 503 : 500).json({
      error: databaseUnavailable
        ? 'Sign-in is temporarily unavailable. Please try again shortly.'
        : 'Could not sign in right now. Please try again.',
    });
  }
});

router.post('/register', authenticateToken, requireRole('ADMIN'), async (req, res) => {
  const { username, email, role, firstName, lastName, phoneNumber, gender, educationLevel, nationalId } = req.body;
  try {
    const temporaryPassword = crypto.randomBytes(18).toString('base64url');
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const user = await prisma.user.create({
      data: {
        username, email, passwordHash, role, firstName, lastName, phoneNumber,
        gender: gender || null,
        educationLevel: educationLevel || null,
        nationalIdEncrypted: encryptPii(nationalId),
        mustChangePassword: true,
        passwordResetExpiresAt: expiresAt,
      }
    });
    await logAction(req.user.id, 'CREATE_USER', 'User', user.id, { username, role }, req);
    const emailResult = await sendAccountSetupEmail({ to: user.email, firstName: user.firstName, username: user.username, temporaryPassword, expiresAt });
    res.status(201).json({
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      emailSent: emailResult.sent,
      emailIssue: emailResult.sent ? null : emailResult.reason,
      temporaryPassword,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    res.status(400).json({ error: 'Registration failed, possibly duplicate username or email' });
  }
});

router.post('/refresh', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.sendStatus(401);
  
  jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, async (err, payload) => {
    if (err) return res.sendStatus(403);
    try {
      const user = await prisma.user.findUnique({ where: { id: payload.id } });
      if (!user || !user.isActive || Number(payload.tokenVersion ?? 0) !== user.tokenVersion) return res.sendStatus(403);
      if (user.mustChangePassword && user.passwordResetExpiresAt && user.passwordResetExpiresAt <= new Date()) return res.sendStatus(403);
      const token = jwt.sign({
        id: user.id,
        username: user.username,
        role: user.role,
        tokenVersion: user.tokenVersion,
        mustChangePassword: user.mustChangePassword,
      }, process.env.JWT_SECRET, { expiresIn: '1d' });
      res.json({ token, mustChangePassword: user.mustChangePassword });
    } catch (error) {
      console.error('Token refresh error:', error.code || error.name);
      res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
    }
  });
});

router.post('/logout', (req, res) => {
  res.json({ message: 'Logged out successfully' });
});

router.post('/change-password', authenticateToken, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
    return res.status(400).json({ error: 'Provide your current password and a new password with at least 8 characters.' });
  }
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
      return res.status(400).json({ error: 'Your current password is incorrect.' });
    }
    if (await bcrypt.compare(newPassword, user.passwordHash)) {
      return res.status(400).json({ error: 'Choose a new password that differs from your current or temporary password.' });
    }
    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        mustChangePassword: false,
        passwordResetExpiresAt: null,
        tokenVersion: { increment: 1 },
      },
    });
    const tokenPayload = { id: updatedUser.id, username: updatedUser.username, role: updatedUser.role, tokenVersion: updatedUser.tokenVersion, mustChangePassword: false };
    const token = jwt.sign(tokenPayload, process.env.JWT_SECRET, { expiresIn: '1d' });
    const refreshToken = jwt.sign({ id: updatedUser.id, tokenVersion: updatedUser.tokenVersion }, process.env.JWT_REFRESH_SECRET, { expiresIn: '7d' });
    await logAction(user.id, 'CHANGE_PASSWORD', 'User', user.id, { forcedReset: Boolean(user.mustChangePassword) }, req);
    res.json({ message: 'Password updated successfully.', token, refreshToken, mustChangePassword: false });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Could not update your password.' });
  }
});

router.post('/internal/verify', authenticateToken, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user.id } });
  if (!user || !user.isActive) return res.sendStatus(403);
  res.json({ user: { id: user.id, username: user.username, role: user.role } });
});

module.exports = router;
