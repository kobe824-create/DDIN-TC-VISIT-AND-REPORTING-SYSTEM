const nodemailer = require('nodemailer');

let cachedTransport;
let cachedConfigurationKey;

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function getMailTransport() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const user = String(process.env.SMTP_USER || '').trim();
  const password = String(process.env.SMTP_PASSWORD || '');
  const from = String(process.env.SMTP_FROM || user).trim();
  const port = Number.parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true';

  if (!host || !user || !password || !from) return { configured: false };
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return { configured: false };

  const configurationKey = `${host}\0${port}\0${secure}\0${user}\0${password}\0${from}`;
  if (!cachedTransport || cachedConfigurationKey !== configurationKey) {
    cachedTransport = nodemailer.createTransport({
      host,
      port,
      secure,
      requireTLS: !secure,
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
      auth: { user, pass: password },
    }, { from });
    cachedConfigurationKey = configurationKey;
  }
  return { configured: true, transport: cachedTransport, from };
}

async function sendAccountSetupEmail({ to, firstName, username, temporaryPassword, expiresAt }) {
  const mail = getMailTransport();
  if (!mail.configured) return { sent: false, reason: 'not_configured' };

  const publicUrl = String(process.env.PUBLIC_APP_URL || 'https://visit.moolacore.com').trim().replace(/\/+$/, '');
  let loginUrl;
  try {
    const parsedUrl = new URL(publicUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) return { sent: false, reason: 'invalid_app_url' };
    loginUrl = `${parsedUrl.origin}/login`;
  } catch {
    return { sent: false, reason: 'invalid_app_url' };
  }

  const safeFirstName = escapeHtml(firstName || 'there');
  const safeUsername = escapeHtml(username);
  const safePassword = escapeHtml(temporaryPassword);
  const expiry = new Date(expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Kigali' });
  const text = [
    `Hello ${firstName || 'there'},`,
    '',
    'Your DDIN TC Daily Tool account is ready.',
    `Sign in: ${loginUrl}`,
    `Username: ${username}`,
    `Temporary password: ${temporaryPassword}`,
    `This temporary password expires ${expiry} (Kigali time). You will be asked to choose a private password after signing in.`,
    '',
    'If you were not expecting this account, contact your DDIN administrator.',
  ].join('\n');

  try {
    await mail.transport.sendMail({
      from: mail.from,
      to,
      subject: 'Your DDIN TC Daily Tool account is ready',
      text,
      html: `<!doctype html><html><body style="margin:0;background:#f5f7fb;font-family:Arial,sans-serif;color:#182235"><main style="max-width:560px;margin:32px auto;padding:28px;background:#fff;border:1px solid #dce2ed;border-radius:14px"><p style="color:#5135ad;font-weight:700">DDIN · TC Daily Tool</p><h1 style="font-size:22px">Your account is ready</h1><p>Hello ${safeFirstName}, sign in with the details below. You will be asked to choose a private password after your first sign-in.</p><p><a href="${escapeHtml(loginUrl)}" style="display:inline-block;padding:12px 18px;background:#30275f;color:#fff;text-decoration:none;border-radius:8px">Open the sign-in page</a></p><p><strong>Username</strong><br><code>${safeUsername}</code></p><p><strong>Temporary password</strong><br><code>${safePassword}</code></p><p>This temporary password expires ${escapeHtml(expiry)} Kigali time.</p><p style="color:#64748b;font-size:13px">If you were not expecting this account, contact your DDIN administrator.</p></main></body></html>`,
    });
    return { sent: true };
  } catch {
    return { sent: false, reason: 'send_failed' };
  }
}

module.exports = { sendAccountSetupEmail };
