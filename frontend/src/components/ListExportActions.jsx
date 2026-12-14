import React, { useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { downloadRowsAsCsv, writeRowsToPdfWindow } from '../utils/list-export';

export default function ListExportActions({
  filename,
  title,
  subtitle,
  columns,
  rows = [],
  loadRows,
  disabled = false,
  compact = false,
}) {
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');

  const exportList = async (format) => {
    if (busy || disabled) return;
    setNotice('');
    let printWindow = null;
    if (format === 'pdf') {
      printWindow = window.open('', '_blank');
      if (!printWindow) {
        setNotice('Allow pop-ups to create the PDF.');
        return;
      }
    }
    setBusy(format);
    try {
      const allRows = loadRows ? await loadRows() : rows;
      if (format === 'csv') downloadRowsAsCsv({ filename, columns, rows: allRows || [] });
      else writeRowsToPdfWindow(printWindow, { filename, title, subtitle: subtitle || `${(allRows || []).length.toLocaleString()} rows`, columns, rows: allRows || [] });
      if (!allRows?.length) setNotice('This list has no rows to export.');
    } catch (error) {
      if (printWindow && !printWindow.closed) printWindow.close();
      setNotice(error?.response?.data?.error || error.message || 'Could not export this list.');
    } finally {
      setBusy('');
    }
  };

  return <div className={`list-export-actions${compact ? ' compact' : ''}`}>
    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportList('csv')} disabled={disabled || Boolean(busy)} title="Download the filtered list as CSV">
      <Download size={14} />{busy === 'csv' ? 'Preparing…' : 'Download CSV'}
    </button>
    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void exportList('pdf')} disabled={disabled || Boolean(busy)} title="Print or save the filtered list as PDF">
      <Printer size={14} />{busy === 'pdf' ? 'Preparing…' : 'Download PDF'}
    </button>
    {notice && <span className="list-export-notice" role="status">{notice}</span>}
  </div>;
}
