import React, { useEffect, useMemo, useState } from 'react';
import api from '../api';

export default function TerritoryLocationFields({ value, onChange, required = false, districtLocked = false, idPrefix = 'agent-location' }) {
  const [territories, setTerritories] = useState([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    api.get('/api/v1/territories', { params: { purpose: 'LOCATION' } })
      .then(({ data }) => { if (active) setTerritories(Array.isArray(data) ? data : []); })
      .catch((err) => { if (active) setError(err.response?.data?.error || 'Could not load the territory list.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const districts = useMemo(() => territories.filter((item) => item.type === 'DISTRICT' && item.isActive), [territories]);
  const sectors = useMemo(() => territories.filter((item) => item.type === 'SECTOR' && item.isActive && item.parentId === value.territoryId), [territories, value.territoryId]);
  const cells = useMemo(() => territories.filter((item) => item.type === 'CELL' && item.isActive && item.parentId === value.sectorId), [territories, value.sectorId]);
  const villages = useMemo(() => territories.filter((item) => item.type === 'VILLAGE' && item.isActive && item.parentId === value.cellId), [territories, value.cellId]);
  const venueEntered = Boolean(String(value.venue || '').trim());
  const partialCellVillage = Boolean(value.cellId) !== Boolean(value.villageId);
  const valid = required
    ? Boolean(value.territoryId && value.sectorId && value.cellId && value.villageId && venueEntered) && !partialCellVillage
    : !venueEntered || Boolean(value.territoryId && value.sectorId && !partialCellVillage);

  const update = (field, next, resets = {}) => onChange((current) => ({ ...current, ...resets, [field]: next }));
  const inputId = (field) => `${idPrefix}-${field}`;
  const selectField = (field, label, options, disabled = false) => <label key={field} htmlFor={inputId(field)}>{label}
    <select id={inputId(field)} className="input" value={value[field] || ''} disabled={disabled || loading} onChange={(event) => update(field, event.target.value, field === 'territoryId' ? { sectorId: '', cellId: '', villageId: '' } : field === 'sectorId' ? { cellId: '', villageId: '' } : field === 'cellId' ? { villageId: '' } : {})}>
      <option value="">Choose {label.toLowerCase()}</option>
      {options.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
  </label>;

  return <div className="territory-location-fields">
    {error && <p className="request-modal-error" role="alert">{error}</p>}
    <div className="request-route-fields">
      {selectField('territoryId', 'District', districts, districtLocked)}
      {selectField('sectorId', 'Sector', sectors, !value.territoryId)}
      {selectField('cellId', 'Cell', cells, !value.sectorId || (!required && !venueEntered))}
      {selectField('villageId', 'Village', villages, !value.cellId || (!required && !venueEntered))}
      <label htmlFor={inputId('venue')}>Venue{required ? '' : ' (optional)'}
        <input id={inputId('venue')} className="input" maxLength={200} value={value.venue || ''} onChange={(event) => update('venue', event.target.value)} placeholder="Agent’s shop or meeting point" />
      </label>
    </div>
    {loading && <small>Loading territory options…</small>}
    {!valid && !loading && <small className="territory-location-hint">Enter a venue with a district and sector. Cell and village must be selected together.</small>}
    {required && !loading && <small className="territory-location-hint">A district, sector, cell, village and venue are required to clear the transfer from this queue.</small>}
  </div>;
}
