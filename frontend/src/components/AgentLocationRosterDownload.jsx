import React, { useState } from 'react';
import { Download } from 'lucide-react';
import api from '../api';
import { useAuth } from '../AuthContext';

export default function AgentLocationRosterDownload({ network, filters = {}, disabled = false }) {
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const isMoolaPlus = network === 'MOOLA_PLUS';
  const networkLabel = isMoolaPlus ? 'Moola Plus' : 'Irembo';
  const endpoint = isMoolaPlus ? '/api/v1/reports/moola-plus/agents' : '/api/v1/reports/irembo/agents';

  if (!['ADMIN', 'MANAGER'].includes(String(user?.role || '').toUpperCase())) return null;

  const downloadRoster = async () => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      const response = await api.get(endpoint, {
        params: { ...filters, download: 'location-roster' },
        responseType: 'blob',
      });
      const blob = response.data;
      if (blob?.type?.includes('application/json')) {
        const payload = JSON.parse(await blob.text());
        throw new Error(payload.error || 'Could not download the agent roster.');
      }
      const contentDisposition = response.headers?.['content-disposition'] || '';
      const filename = contentDisposition.match(/filename="?([^";]+)"?/i)?.[1] || `${isMoolaPlus ? 'moola-plus' : 'irembo'}-agent-location-roster.csv`;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      let message = error?.message;
      if (error?.response?.data instanceof Blob) {
        try { message = JSON.parse(await error.response.data.text()).error || message; } catch { /* Keep the original error message. */ }
      }
      setNotice(message || 'Could not download the agent roster.');
    } finally {
      setBusy(false);
    }
  };

  return <div className="agent-roster-download">
    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void downloadRoster()} disabled={busy || disabled} title={`Download the ${networkLabel} agent locations using the current list filters and saved field locations`}>
      <Download size={14} />{busy ? 'Preparing roster…' : `Download ${networkLabel} location roster CSV`}
    </button>
    {notice && <span className="list-export-notice" role="status">{notice}</span>}
  </div>;
}
