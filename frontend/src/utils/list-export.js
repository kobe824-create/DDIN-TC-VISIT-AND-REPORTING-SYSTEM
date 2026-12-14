const textValue = (value) => {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(textValue).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};

const cellValue = (row, column) => {
  const value = typeof column.value === 'function'
    ? column.value(row)
    : String(column.value || '').split('.').reduce((current, key) => current?.[key], row);
  return textValue(value);
};

const csvCell = (value) => {
  let safe = textValue(value);
  if (/^[\s]*[=+@]/.test(safe) || /^[\s]*-[^\d]/.test(safe)) safe = `'${safe}`;
  return `"${safe.replaceAll('"', '""')}"`;
};

export function downloadRowsAsCsv({ filename, columns, rows }) {
  const content = [columns.map(({ label }) => label), ...rows.map((row) => columns.map((column) => cellValue(row, column)))]
    .map((line) => line.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([`\uFEFF${content}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const escapeHtml = (value) => textValue(value).replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]));

export function writeRowsToPdfWindow(printWindow, { filename, title, subtitle, columns, rows }) {
  if (!printWindow || printWindow.closed) throw new Error('The PDF print window was blocked. Allow pop-ups and try again.');
  const heading = escapeHtml(title);
  const description = escapeHtml(subtitle || `${rows.length.toLocaleString()} rows`);
  const headers = columns.map(({ label }) => `<th>${escapeHtml(label)}</th>`).join('');
  const body = rows.map((row) => `<tr>${columns.map((column) => `<td>${escapeHtml(cellValue(row, column))}</td>`).join('')}</tr>`).join('');
  const orientation = columns.length > 6 ? 'landscape' : 'portrait';
  printWindow.document.open();
  printWindow.document.write(`<!doctype html>
    <html><head><meta charset="utf-8"><title>${escapeHtml(filename)}</title>
    <style>
      @page { size: A4 ${orientation}; margin: 12mm; }
      * { box-sizing: border-box; }
      body { color: #1c2340; font: 11px/1.45 Arial, sans-serif; margin: 0; }
      header { border-bottom: 2px solid #302b62; margin-bottom: 16px; padding-bottom: 10px; }
      h1 { font-size: 20px; margin: 0 0 4px; }
      p { color: #59627a; margin: 0; }
      .meta { color: #59627a; font-size: 10px; margin-top: 7px; }
      table { border-collapse: collapse; width: 100%; }
      thead { display: table-header-group; }
      th, td { border: 1px solid #d9dce5; padding: 6px 7px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
      th { background: #f1f2f7; color: #302b62; font-size: 9px; text-transform: uppercase; }
      tr { break-inside: avoid; }
      tbody tr:nth-child(even) { background: #fafafe; }
      .print-tools { display: flex; gap: 8px; margin: 0 0 14px; }
      button { background: #302b62; border: 0; border-radius: 5px; color: white; cursor: pointer; font-size: 12px; padding: 8px 12px; }
      @media print { .print-tools { display: none; } }
    </style></head><body>
    <div class="print-tools"><button onclick="window.print()">Print / Save as PDF</button></div>
    <header><h1>${heading}</h1><p>${description}</p><div class="meta">Generated ${escapeHtml(new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date()))}</div></header>
    <table><thead><tr>${headers}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}">No rows to display.</td></tr>`}</tbody></table>
    <script>window.addEventListener('load', () => setTimeout(() => window.print(), 250));</script>
    </body></html>`);
  printWindow.document.close();
  printWindow.focus();
}

export async function fetchAllPagedRows(api, endpoint, params = {}, {
  pageSize = 100,
  getRows = (payload) => payload?.data || [],
  getPages = (payload) => payload?.meta?.pages ?? payload?.pages ?? 1,
} = {}) {
  const firstResponse = await api.get(endpoint, { params: { ...params, page: 1, limit: pageSize } });
  const firstPayload = firstResponse.data;
  const rows = [...(getRows(firstPayload) || [])];
  const pageCount = Math.max(1, Number(getPages(firstPayload)) || 1);
  if (pageCount > 1000) throw new Error('This list is too large to export at once. Narrow the filters and try again.');
  for (let page = 2; page <= pageCount; page += 1) {
    const response = await api.get(endpoint, { params: { ...params, page, limit: pageSize } });
    rows.push(...(getRows(response.data) || []));
  }
  return rows;
}
