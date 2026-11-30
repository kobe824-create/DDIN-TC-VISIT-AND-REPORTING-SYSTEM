const normalizeRecipientLabel = (value) => String(value || '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLocaleLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const hiddenRecipientLabels = new Set(
  String(process.env.TRANSFER_EXCLUDED_TC_NAMES || 'new tc')
    .split(',')
    .map(normalizeRecipientLabel)
    .filter(Boolean),
);

const compactLabel = (value) => normalizeRecipientLabel(value).replaceAll(' ', '');

function isTransferRecipientExcluded(user) {
  if (!user) return false;
  const labels = [
    `${user.firstName || ''} ${user.lastName || ''}`,
    user.username,
  ].filter(Boolean);
  return labels.some((label) => hiddenRecipientLabels.has(normalizeRecipientLabel(label))
    || [...hiddenRecipientLabels].some((hidden) => compactLabel(hidden) === compactLabel(label)));
}

module.exports = { isTransferRecipientExcluded };
