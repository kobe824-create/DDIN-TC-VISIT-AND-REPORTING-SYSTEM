import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeftRight, Camera, Check, Clock3, Download, History, Package, Plus, RefreshCw, Search, ShieldCheck, Smartphone, Upload, X } from 'lucide-react';
import api, { resolveApiUrl } from '../api';
import { useAuth } from '../AuthContext';
import { useToast } from '../components/Toast';
import PageHeader from '../components/PageHeader';
import LoadingState from '../components/LoadingState';
import EmptyState from '../components/EmptyState';
import './PhoneDistribution.css';

const ROOT = '/api/v1/phone-distribution';
const STATUS = ['AVAILABLE', 'ASSIGNED', 'SOLD', 'RETURNED', 'DAMAGED', 'LOST', 'UNDER_INVESTIGATION'];
const TRANSFER_STATUS = ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED'];
const personName = (person) => [person?.firstName, person?.lastName].filter(Boolean).join(' ') || person?.name || person?.username || '—';
const fmtDate = (value) => value ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' }).format(new Date(value)) : '—';
const fmtDateTime = (value) => value ? new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) : '—';
const modelName = (model) => model ? `${model.brand} ${model.name}` : 'Unknown model';
const holderName = (phone) => phone?.holderMoolaAgent?.name || phone?.holderAgent?.name || (phone?.holderUser ? personName(phone.holderUser) : phone?.status === 'SOLD' ? 'No current holder' : phone?.status === 'RETURNED' ? 'Returned to organization' : 'Organization stock');
const newPhoneRow = () => ({ key: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`, modelId: '', imei: '', imei2: '' });

function saveCsv(filename, rows) {
  const csvCell = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
  link.download = filename;
  link.click();
  URL.revokeObjectURL(link.href);
}

function isValidImei(value) {
  if (!/^\d{15}$/.test(value)) return false;
  let sum = 0;
  for (let index = 0; index < value.length; index += 1) {
    let digit = Number(value[index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

function StatusPill({ children, state = '' }) {
  return <span className={`phone-state phone-state-${String(state).toLowerCase()}`}>{String(children || '').replaceAll('_', ' ')}</span>;
}

function readImeiFromOcr(text, targetField) {
  const normalized = text.toUpperCase().replace(/[‐‑‒–—]/g, '-');
  const requestedLabel = targetField === 'imei' ? '1' : '2';
  const validCandidatesIn = (section) => section.split(/\r?\n/)
    .flatMap((line) => (line.match(/\d[\d\s-]{13,40}\d/g) || []).map((value) => value.replace(/\D/g, '')))
    .filter((value) => value.length === 15 && isValidImei(value));
  const labelPattern = /IMEI\s*([12])\s*[:\-]?/g;
  const labels = [...normalized.matchAll(labelPattern)];
  const labeledCandidates = [];
  labels.forEach((label, index) => {
    if (label[1] !== requestedLabel) return;
    const start = label.index + label[0].length;
    const end = labels[index + 1]?.index ?? normalized.length;
    labeledCandidates.push(...validCandidatesIn(normalized.slice(start, end)));
  });
  const validLabeled = [...new Set(labeledCandidates)];
  if (validLabeled.length === 1) return validLabeled[0];
  if (labels.length) return '';

  // If the label is outside the camera crop, accept only a single valid IMEI.
  // Never guess between the two numbers printed on a dual-SIM package.
  const unlabelledCandidates = [...new Set(validCandidatesIn(normalized))];
  return unlabelledCandidates.length === 1 ? unlabelledCandidates[0] : '';
}

function ScanCamera({ onDetected, onClose, targetField }) {
  const videoRef = useRef(null);
  const onDetectedRef = useRef(onDetected);
  const onCloseRef = useRef(onClose);
  onDetectedRef.current = onDetected;
  onCloseRef.current = onClose;
  const [message, setMessage] = useState('Allow camera access, then center the printed IMEI number under its barcode.');
  useEffect(() => {
    let active = true;
    let detected = false;
    let stream;
    let scanTimer;
    let worker;
    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setMessage(window.isSecureContext === false
          ? 'Camera access requires the secure HTTPS site. Open the platform using its HTTPS address.'
          : 'This browser cannot access a camera. Open the platform in a current mobile browser and allow camera access.');
        return;
      }
      try {
        const video = videoRef.current;
        if (!video) return;
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            frameRate: { ideal: 30, max: 30 },
          },
        });
        video.srcObject = stream;
        await video.play();
        if (!active) return;

        try {
          const track = stream.getVideoTracks()[0];
          const capabilities = track?.getCapabilities?.();
          if (capabilities?.focusMode?.includes('continuous')) {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          }
        } catch { /* Continuous focus is optional and not exposed by every mobile browser. */ }

        setMessage('Loading the on-device number reader…');
        const base = import.meta.env.BASE_URL;
        const { createWorker } = await import('tesseract.js');
        worker = await createWorker('eng', 1, {
          workerPath: `${base}tesseract/worker.min.js`,
          corePath: `${base}tesseract/tesseract-core-lstm.wasm.js`,
          langPath: `${base}tessdata`,
          workerBlobURL: false,
          gzip: true,
          cacheMethod: 'write',
          logger: (progress) => {
            if (!active || progress.status !== 'loading language traineddata') return;
            setMessage(`Preparing number reader… ${Math.round((progress.progress || 0) * 100)}%`);
          },
        });
        if (!active) {
          await worker.terminate();
          return;
        }
        await worker.setParameters({
          tessedit_char_whitelist: '0123456789IMEI:',
          tessedit_pageseg_mode: '6',
          preserve_interword_spaces: '1',
          user_defined_dpi: '300',
        });
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Camera text reading is unavailable.');
        let scanningFrame = false;
        let attempts = 0;
        let pendingCandidate = '';
        let matchingFrames = 0;
        const scanFrame = async () => {
          if (!active || detected) return;
          if (scanningFrame || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) {
            scanTimer = window.setTimeout(scanFrame, 180);
            return;
          }
          scanningFrame = true;
          try {
            const sourceX = Math.round(video.videoWidth * 0.03);
            const sourceY = Math.round(video.videoHeight * 0.35);
            const sourceWidth = Math.round(video.videoWidth * 0.94);
            const sourceHeight = Math.round(video.videoHeight * 0.6);
            const scale = Math.min(2.5, 2200 / sourceWidth);
            canvas.width = Math.round(sourceWidth * scale);
            canvas.height = Math.round(sourceHeight * scale);
            context.imageSmoothingEnabled = true;
            context.imageSmoothingQuality = 'high';
            context.drawImage(video, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, canvas.width, canvas.height);
            const { data: { text } } = await worker.recognize(canvas);
            const candidate = readImeiFromOcr(text, targetField);
            if (candidate && candidate === pendingCandidate) matchingFrames += 1;
            else {
              pendingCandidate = candidate;
              matchingFrames = candidate ? 1 : 0;
            }
            const value = matchingFrames >= 2 ? candidate : '';
            if (value) {
              detected = true;
              stream?.getTracks().forEach((track) => track.stop());
              await worker.terminate();
              worker = null;
              onDetectedRef.current(value);
              onCloseRef.current();
              return;
            }
            attempts += 1;
            if (attempts === 5 && active) {
              setMessage(`Reading IMEI ${targetField === 'imei' ? '1' : '2'}… center only that printed 15-digit number in the frame and hold steady.`);
            }
            if (attempts === 14 && active) {
              setMessage('No clear number yet. Move closer, tap the number area to focus, reduce glare, and keep that IMEI inside the frame.');
            }
          } catch {
            if (active) setMessage('Reading the printed number… keep the IMEI digits in the frame and hold steady.');
          } finally {
            scanningFrame = false;
            if (active && !detected) scanTimer = window.setTimeout(scanFrame, 500);
          }
        };
        setMessage(`Reading IMEI ${targetField === 'imei' ? '1' : '2'} automatically. Center its printed 15 digits under the barcode in the frame.`);
        scanTimer = window.setTimeout(scanFrame, 300);
      } catch (error) {
        if (!active) return;
        stream?.getTracks().forEach((track) => track.stop());
        worker?.terminate();
        worker = null;
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
          setMessage('Camera access was blocked. Allow camera permission in your browser settings and open the secure HTTPS site.');
        } else if (error.name === 'NotFoundError') {
          setMessage('No camera was found on this device. Enter the 15-digit IMEI manually.');
        } else if (error.name === 'NotReadableError') {
          setMessage('The camera is busy in another app. Close that app and try again.');
        } else {
          setMessage('The camera or number reader could not start. Check camera permission and HTTPS, then enter the 15-digit IMEI manually.');
        }
      }
    };
    start();
    return () => {
      active = false;
      window.clearTimeout(scanTimer);
      stream?.getTracks().forEach((track) => track.stop());
      worker?.terminate();
      videoRef.current?.pause();
      if (videoRef.current) videoRef.current.srcObject = null;
    };
  }, [targetField]);
  return <div className="phone-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><section className="phone-modal phone-scan-modal" role="dialog" aria-modal="true" aria-labelledby="scan-title"><header><div><h2 id="scan-title">Read the printed IMEI</h2><p>Point the camera at the 15 digits printed below the barcode.</p></div><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close camera reader"><X size={18} /></button></header><div className="phone-camera-preview"><video ref={videoRef} autoPlay playsInline muted aria-label="Camera view for reading printed IMEI numbers" /><span className="phone-scan-target" aria-hidden="true" /></div><p className="phone-help">{message}</p><button className="btn btn-secondary" onClick={onClose}>Close camera</button></section></div>;
}

export default function PhoneDistribution() {
  const { user } = useAuth();
  const { addToast } = useToast();
  const role = user?.role?.toUpperCase();
  const isAdmin = role === 'ADMIN';
  const isTc = role === 'TC';
  const tabs = useMemo(() => [
    { id: 'overview', label: 'Overview' },
    { id: 'inventory', label: 'Inventory' },
    { id: 'transfers', label: 'Transfers' },
    ...(isAdmin ? [{ id: 'receive', label: 'Receive stock' }, { id: 'models', label: 'Phone models' }, { id: 'audit', label: 'Audit trail' }] : []),
    ...(isAdmin || isTc ? [{ id: 'champions', label: 'Champions' }] : []),
  ], [isAdmin, isTc]);
  const [tab, setTab] = useState('overview');
  const [dashboard, setDashboard] = useState(null);
  const [recentSales, setRecentSales] = useState([]);
  const [recentSalesError, setRecentSalesError] = useState('');
  const [dashboardDetail, setDashboardDetail] = useState(null);
  const [tcOverviewRows, setTcOverviewRows] = useState([]);
  const [tcOverviewMeta, setTcOverviewMeta] = useState({ total: 0, page: 1, pages: 0 });
  const [tcOverviewSearch, setTcOverviewSearch] = useState('');
  const [tcOverviewPage, setTcOverviewPage] = useState(1);
  const [tcOverviewLoading, setTcOverviewLoading] = useState(false);
  const [tcOverviewError, setTcOverviewError] = useState('');
  const [models, setModels] = useState([]);
  const [inventory, setInventory] = useState([]);
  const [inventoryMeta, setInventoryMeta] = useState({ total: 0, page: 1, pages: 0 });
  const [transfers, setTransfers] = useState([]);
  const [champions, setChampions] = useState([]);
  const [users, setUsers] = useState([]);
  const [agents, setAgents] = useState([]);
  const [agentTotal, setAgentTotal] = useState(0);
  const [agentPages, setAgentPages] = useState(0);
  const [agentPage, setAgentPage] = useState(1);
  const [agentSearch, setAgentSearch] = useState('');
  const [agentSort, setAgentSort] = useState('name');
  const [championSort, setChampionSort] = useState('name');
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [exportingAgents, setExportingAgents] = useState(false);
  const [recipientAgents, setRecipientAgents] = useState([]);
  const [recipientSearch, setRecipientSearch] = useState('');
  const [agentFilterSearch, setAgentFilterSearch] = useState('');
  const [agentFilterOptions, setAgentFilterOptions] = useState([]);
  const [districts, setDistricts] = useState([]);
  const [selectedDistrictId, setSelectedDistrictId] = useState('');
  const [territories, setTerritories] = useState([]);
  const [audit, setAudit] = useState([]);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({ search: '', status: '', modelId: '', fromDate: '', toDate: '', holderUserId: '', holderRole: '', agentId: '', transferStatus: '' });
  const [auditFilters, setAuditFilters] = useState({ search: '', action: '', fromDate: '', toDate: '' });
  const [auditQuery, setAuditQuery] = useState({ search: '', action: '', fromDate: '', toDate: '' });
  const [selectedPhones, setSelectedPhones] = useState([]);
  const [history, setHistory] = useState(null);
  const [scanTarget, setScanTarget] = useState(null);
  const [oneTimePassword, setOneTimePassword] = useState(null);
  const [credentialWorking, setCredentialWorking] = useState(false);
  const [selectedTcId, setSelectedTcId] = useState('');
  const [modelForm, setModelForm] = useState({ id: '', brand: '', name: '', description: '', imageUrl: '' });
  const [receiptForm, setReceiptForm] = useState({ supplier: '', receivedAt: new Date().toISOString().slice(0, 10), reference: '', notes: '', phones: [newPhoneRow()] });
  const [championForm, setChampionForm] = useState({ firstName: '', lastName: '', email: '', phoneNumber: '', territoryId: '', tcId: '' });
  const [recipient, setRecipient] = useState('');
  const [reason, setReason] = useState('');
  const [transferStatus, setTransferStatus] = useState('');
  const [transferSearch, setTransferSearch] = useState('');
  const refreshRef = useRef(() => {});
  const tcOverviewRequestRef = useRef(0);

  const loadDashboard = useCallback(async () => {
    const { data } = await api.get(`${ROOT}/dashboard`, { params: { fromDate: filters.fromDate || undefined, toDate: filters.toDate || undefined, modelId: filters.modelId || undefined } });
    setDashboard(data);
  }, [filters.fromDate, filters.toDate, filters.modelId]);

  const detailParams = useCallback((requestedPage, requestedLimit) => ({
    page: requestedPage,
    limit: requestedLimit,
    fromDate: filters.fromDate || undefined,
    toDate: filters.toDate || undefined,
    modelId: filters.modelId || undefined,
  }), [filters.fromDate, filters.modelId, filters.toDate]);

  const loadRecentSales = useCallback(async () => {
    if (!isAdmin) return;
    const { data } = await api.get(`${ROOT}/dashboard/details/sold`, { params: detailParams(1, 8) });
    setRecentSales(data.data || []);
    setRecentSalesError('');
  }, [detailParams, isAdmin]);

  const openDashboardDetail = useCallback(async (metric, label, requestedPage = 1) => {
    setDashboardDetail({ metric, label, data: [], total: 0, page: requestedPage, pages: 0, loading: true, error: '' });
    try {
      const { data } = await api.get(`${ROOT}/dashboard/details/${metric}`, { params: detailParams(requestedPage, 15) });
      setDashboardDetail({ ...data, metric, label, loading: false, error: '' });
    } catch (err) {
      setDashboardDetail((current) => current?.metric === metric
        ? { ...current, loading: false, error: err.response?.data?.error || 'Could not load these records.' }
        : current);
    }
  }, [detailParams]);

  const openPhoneHistory = useCallback(async (phoneId) => {
    try {
      const { data } = await api.get(`${ROOT}/inventory/${phoneId}/history`);
      setDashboardDetail(null);
      setHistory(data);
    } catch (err) {
      addToast(err.response?.data?.error || 'Phone history could not be loaded.', 'error');
    }
  }, [addToast]);

  const loadTcOverview = useCallback(async (requestedPage = tcOverviewPage, search = tcOverviewSearch) => {
    if (!isAdmin) return;
    const requestId = ++tcOverviewRequestRef.current;
    const { data } = await api.get(`${ROOT}/dashboard/tc-stock`, {
      params: { page: requestedPage, limit: 15, search: search.trim() || undefined },
    });
    if (requestId !== tcOverviewRequestRef.current) return;
    setTcOverviewRows(data.data || []);
    setTcOverviewMeta({ total: data.total || 0, page: data.page || requestedPage, pages: data.pages || 0 });
  }, [isAdmin, tcOverviewPage, tcOverviewSearch]);

  const loadInventory = useCallback(async (requestedPage = page) => {
    const { data } = await api.get(`${ROOT}/inventory`, { params: { ...filters, page: requestedPage, limit: 25 } });
    setInventory(data.data || []);
    setInventoryMeta({ total: data.total || 0, page: data.page || requestedPage, pages: data.pages || 0 });
  }, [filters, page]);

  const loadTransfers = useCallback(async () => {
    const { data } = await api.get(`${ROOT}/transfers`, { params: { status: transferStatus || undefined, search: transferSearch.trim() || undefined } });
    setTransfers(data.data || []);
  }, [transferSearch, transferStatus]);

  const loadLookups = useCallback(async () => {
    const jobs = [api.get(`${ROOT}/models`), api.get(`${ROOT}/champions`, { params: isAdmin ? { includeInactive: 'true' } : undefined }), api.get(`${ROOT}/users`)];
    const [modelResult, championResult, userResult] = await Promise.all(jobs);
    setModels(modelResult.data.data || []);
    setChampions(championResult.data.data || []);
    setUsers(userResult.data.data || []);
  }, [isAdmin]);

  const loadAgents = useCallback(async (requestedPage = agentPage, search = agentSearch) => {
    const { data } = await api.get(`${ROOT}/agents`, { params: { page: requestedPage, limit: 20, search: search.trim() || undefined, sort: agentSort } });
    setAgents(data.data || []);
    setAgentTotal(data.total || 0);
    setAgentPages(data.pages || 0);
  }, [agentPage, agentSearch, agentSort]);

  const loadAudit = useCallback(async () => {
    if (!isAdmin) return;
    const { data } = await api.get(`${ROOT}/audit`, { params: { limit: 100, ...auditQuery } });
    setAudit(data.data || []);
  }, [auditQuery, isAdmin]);

  const refresh = useCallback(async () => {
    setError('');
    try {
      await Promise.all([loadDashboard(), loadInventory(), loadTransfers(), loadLookups(), isAdmin ? loadAudit() : Promise.resolve()]);
    } catch (err) {
      setError(err.response?.data?.error || 'Could not load phone distribution data.');
    } finally { setLoading(false); }
  }, [isAdmin, loadAudit, loadDashboard, loadInventory, loadLookups, loadTransfers]);
  refreshRef.current = refresh;

  useEffect(() => { setLoading(true); refresh(); }, [refresh]);
  useEffect(() => { setPage(1); }, [filters]);
  useEffect(() => { loadInventory(page).catch((err) => setError(err.response?.data?.error || 'Could not load inventory.')); }, [loadInventory, page]);
  useEffect(() => { loadTransfers().catch((err) => setError(err.response?.data?.error || 'Could not load transfers.')); }, [loadTransfers]);
  useEffect(() => {
    if (tab !== 'overview' || !isAdmin) return;
    let active = true;
    setTcOverviewLoading(true);
    setTcOverviewError('');
    const timer = window.setTimeout(() => {
      loadTcOverview().catch((err) => {
        if (active) setTcOverviewError(err.response?.data?.error || 'Could not load TC stock and activity.');
      }).finally(() => { if (active) setTcOverviewLoading(false); });
    }, tcOverviewSearch.trim() ? 220 : 0);
    return () => { active = false; tcOverviewRequestRef.current += 1; window.clearTimeout(timer); };
  }, [isAdmin, loadTcOverview, tab, tcOverviewSearch]);
  useEffect(() => {
    if (tab !== 'overview' || !isAdmin) return;
    let active = true;
    setRecentSalesError('');
    loadRecentSales().catch((err) => {
      if (active) setRecentSalesError(err.response?.data?.error || 'Could not load recent sales.');
    });
    return () => { active = false; };
  }, [isAdmin, loadRecentSales, tab]);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      setAgentsLoading(true);
      loadAgents().catch((err) => { if (active) setError(err.response?.data?.error || 'Could not load Agents.'); })
        .finally(() => { if (active) setAgentsLoading(false); });
    }, 220);
    return () => { active = false; window.clearTimeout(timer); };
  }, [loadAgents]);
  useEffect(() => {
    if (tab !== 'champions') return;
    const params = isAdmin && selectedTcId ? { tcId: selectedTcId } : undefined;
    setDistricts([]);
    setTerritories([]);
    setSelectedDistrictId('');
    setChampionForm((current) => ({ ...current, territoryId: '' }));
    if (isAdmin && !selectedTcId) return;
    api.get(`${ROOT}/territories`, { params }).then(({ data }) => setDistricts(data.data || [])).catch((err) => setError(err.response?.data?.error || 'Could not load assigned districts.'));
  }, [isAdmin, selectedTcId, tab]);

  useEffect(() => {
    if (tab !== 'champions' || !selectedDistrictId) {
      setTerritories([]);
      return;
    }
    const params = { parentId: selectedDistrictId, ...(isAdmin ? { tcId: selectedTcId } : {}) };
    api.get(`${ROOT}/territories`, { params }).then(({ data }) => setTerritories(data.data || [])).catch((err) => setError(err.response?.data?.error || 'Could not load sectors in this district.'));
  }, [isAdmin, selectedDistrictId, selectedTcId, tab]);

  useEffect(() => {
    if (tab !== 'inventory' || !selectedPhones.length || isAdmin || recipientSearch.trim().length < 2) {
      setRecipientAgents([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      api.get(`${ROOT}/agents`, { params: { page: 1, limit: 50, search: recipientSearch.trim() } })
        .then(({ data }) => { if (active) setRecipientAgents(data.data || []); })
        .catch(() => { if (active) setRecipientAgents([]); });
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [isAdmin, recipientSearch, selectedPhones.length, tab]);

  useEffect(() => {
    const shouldSearch = tab === 'inventory' && ((isAdmin && filters.holderRole === 'AGENT') || !isAdmin);
    if (!shouldSearch || agentFilterSearch.trim().length < 2) {
      setAgentFilterOptions([]);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      api.get(`${ROOT}/agents`, { params: { page: 1, limit: 50, search: agentFilterSearch.trim() } })
        .then(({ data }) => { if (active) setAgentFilterOptions(data.data || []); })
        .catch(() => { if (active) setAgentFilterOptions([]); });
    }, 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [agentFilterSearch, filters.holderRole, isAdmin, tab]);

  useEffect(() => {
    const controller = new AbortController();
    let reconnectTimer;
    const keepFresh = setInterval(() => { loadTransfers().catch(() => {}); }, 5 * 60 * 1000);
    const connect = async () => {
      try {
        const token = localStorage.getItem('token');
        if (!token) return;
        const response = await fetch(resolveApiUrl(`${ROOT}/events`), { headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' }, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error('Transfer notifications are temporarily unavailable.');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const events = pending.split('\n\n'); pending = events.pop() || '';
          for (const event of events) {
            if (!event.includes('event: transfer')) continue;
            addToast('Phone transfer activity updated.');
            refreshRef.current();
          }
        }
      } catch { /* Reconnect quietly; users can still refresh or open transfers manually. */ }
      if (!controller.signal.aborted) reconnectTimer = setTimeout(connect, 2500);
    };
    connect();
    return () => { controller.abort(); clearTimeout(reconnectTimer); clearInterval(keepFresh); };
  }, [addToast, loadTransfers]);

  const updateFilter = (key, value) => { setFilters((current) => ({ ...current, [key]: value })); setPage(1); };
  const setPhoneRow = (key, field, value) => setReceiptForm((current) => ({ ...current, phones: current.phones.map((phone) => phone.key === key ? { ...phone, [field]: value } : phone) }));
  const canSelectPhone = (phone) => !phone.pendingTransferId && ['AVAILABLE', 'ASSIGNED'].includes(phone.status) && (isAdmin ? !phone.holderUserId && !phone.holderAgentId && !phone.holderMoolaAgentId && phone.status === 'AVAILABLE' : phone.holderUserId === user?.id && !phone.holderAgentId && !phone.holderMoolaAgentId);

  const submitReceipt = async (event) => {
    event.preventDefault();
    const invalidPhone = receiptForm.phones.find((phone) => !isValidImei(phone.imei) || !isValidImei(phone.imei2));
    if (invalidPhone) {
      const row = receiptForm.phones.indexOf(invalidPhone) + 1;
      const field = !isValidImei(invalidPhone.imei) ? 'IMEI 1' : 'IMEI 2';
      addToast(`Phone ${row}: enter or scan a valid 15-digit ${field}.`, 'error');
      return;
    }
    setWorking(true);
    try {
      const { data } = await api.post(`${ROOT}/receipts`, receiptForm);
      addToast(`Receipt recorded: ${data.receipt.quantity} phone${data.receipt.quantity === 1 ? '' : 's'}.`);
      setReceiptForm({ supplier: '', receivedAt: new Date().toISOString().slice(0, 10), reference: '', notes: '', phones: [newPhoneRow()] });
      await refresh(); setTab('inventory');
    } catch (err) { addToast(err.response?.data?.error || 'The receipt could not be saved.', 'error'); }
    finally { setWorking(false); }
  };

  const submitModel = async (event) => {
    event.preventDefault(); setWorking(true);
    try {
      if (modelForm.id) await api.patch(`${ROOT}/models/${modelForm.id}`, modelForm);
      else await api.post(`${ROOT}/models`, modelForm);
      addToast(modelForm.id ? 'Phone model updated.' : 'Phone model created.');
      setModelForm({ id: '', brand: '', name: '', description: '', imageUrl: '' });
      await loadLookups();
    } catch (err) { addToast(err.response?.data?.error || 'The model could not be saved.', 'error'); }
    finally { setWorking(false); }
  };

  const uploadModelImage = async (modelId, file) => {
    if (!file) return;
    const formData = new FormData(); formData.append('image', file);
    try {
      await api.post(`${ROOT}/models/${modelId}/image`, formData, { headers: { 'Content-Type': 'multipart/form-data' } });
      addToast('Model image uploaded.'); await loadLookups();
    } catch (err) { addToast(err.response?.data?.error || 'Image upload failed.', 'error'); }
  };

  const submitChampion = async (event) => {
    event.preventDefault(); setWorking(true);
    try {
      const payload = { ...championForm, ...(isAdmin ? { tcId: selectedTcId || championForm.tcId } : {}) };
      const { data } = await api.post(`${ROOT}/champions`, payload);
      setOneTimePassword({
        username: data.champion.username,
        email: data.champion.email,
        password: data.temporaryPassword || null,
        expiresAt: data.expiresAt || null,
        emailSent: Boolean(data.emailSent),
        accountCreated: Boolean(data.accountCreated),
        assignmentId: data.assignment?.id || null,
      });
      addToast(data.temporaryPassword ? data.emailSent ? `Champion account created. Setup email sent to ${data.champion.email}.` : 'Champion account created, but email was not delivered. Save the temporary password now.' : 'Champion assignment saved; the existing account keeps its current password.');
      setChampionForm({ firstName: '', lastName: '', email: '', phoneNumber: '', territoryId: '', tcId: '' }); await refresh();
    } catch (err) { addToast(err.response?.data?.error || 'Champion could not be registered.', 'error'); }
    finally { setWorking(false); }
  };

  const resetChampionCredentials = async () => {
    if (!oneTimePassword?.assignmentId) return;
    setCredentialWorking(true);
    try {
      const { data } = await api.post(`${ROOT}/champions/${oneTimePassword.assignmentId}/reset-credentials`, {});
      setOneTimePassword((current) => ({
        ...current,
        username: data.champion.username,
        email: data.champion.email,
        password: data.temporaryPassword,
        expiresAt: data.expiresAt,
        emailSent: Boolean(data.emailSent),
        accountCreated: false,
      }));
      addToast(data.emailSent ? `Temporary sign-in details emailed to ${data.champion.email}.` : 'Temporary password generated. Save it now; email delivery failed.');
    } catch (err) {
      addToast(err.response?.data?.error || 'Champion credentials could not be reset.', 'error');
    } finally {
      setCredentialWorking(false);
    }
  };

  const submitTransfer = async (event) => {
    event.preventDefault();
    if (!selectedPhones.length) return;
    const recipientUserId = isAdmin ? recipient : recipient.startsWith('user:') ? recipient.slice(5) : null;
    const recipientMoolaAgentId = isAdmin || recipientUserId ? null : recipient;
    setWorking(true);
    try {
      const { data } = await api.post(`${ROOT}/transfers`, { phoneIds: selectedPhones, ...(recipientMoolaAgentId ? { recipientMoolaAgentId } : { recipientUserId }), reason });
      addToast(data.recipientAcknowledgement === 'Distributor-confirmed handoff' ? 'Agent handoff recorded.' : 'Transfer request sent. The recipient will be notified.');
      setSelectedPhones([]); setRecipient(''); setRecipientSearch(''); setReason(''); await refresh(); await loadAgents();
    } catch (err) { addToast(err.response?.data?.error || 'Transfer could not be created.', 'error'); }
    finally { setWorking(false); }
  };

  const decideTransfer = async (transfer, action) => {
    setWorking(true);
    try { await api.post(`${ROOT}/transfers/${transfer.id}/${action}`, {}); addToast(`Transfer ${action}ed.`); await refresh(); }
    catch (err) { addToast(err.response?.data?.error || `Could not ${action} transfer.`, 'error'); }
    finally { setWorking(false); }
  };

  const reverseTransfer = async (transfer, phone) => {
    const identifiers = [phone.serialNumber, phone.imei && `IMEI 1 ${phone.imei}`, phone.imei2 && `IMEI 2 ${phone.imei2}`].filter(Boolean).join('\n');
    if (!window.confirm(`Return this phone from ${transfer.recipientMoolaAgent?.name || transfer.recipientAgent?.name || 'the Agent'} to ${personName(transfer.senderUser)}?\n\n${identifiers || phone.id}`)) return;
    const note = window.prompt('Reason for reversing this handoff:', 'Phone handoff entered in error');
    if (!note?.trim()) return;
    setWorking(true);
    try {
      await api.post(`${ROOT}/transfers/${transfer.id}/reverse`, { phoneIds: [phone.id], note: note.trim() });
      addToast('Phone handoff reversed; this phone is back with the sender.');
      await refresh();
      await loadAgents();
    } catch (err) { addToast(err.response?.data?.error || 'The handoff could not be reversed.', 'error'); }
    finally { setWorking(false); }
  };

  const updatePhoneStatus = async (phone, status) => {
    const note = window.prompt(`Optional note for marking this phone ${status.toLowerCase().replaceAll('_', ' ')}:`, '');
    if (note === null) return;
    try { await api.patch(`${ROOT}/inventory/${phone.id}/status`, { status, note }); addToast(`Phone marked ${status.toLowerCase().replaceAll('_', ' ')}.`); await refresh(); }
    catch (err) { addToast(err.response?.data?.error || 'Phone status could not be changed.', 'error'); }
  };

  const openHistory = async (phone) => {
    try { const { data } = await api.get(`${ROOT}/inventory/${phone.id}/history`); setHistory(data); }
    catch (err) { addToast(err.response?.data?.error || 'Phone history could not be loaded.', 'error'); }
  };

  const downloadInventory = () => saveCsv('macye-macye-inventory.csv', [
    ['Model', 'Serial number', 'IMEI', 'IMEI 2', 'Status', 'Current holder', 'Received'],
    ...inventory.map((phone) => [modelName(phone.model), phone.serialNumber, phone.imei, phone.imei2, phone.pendingTransfer ? 'TRANSFER_PENDING' : phone.status, holderName(phone), phone.receivedAt]),
  ]);

  const downloadAgentPhoneList = async () => {
    setExportingAgents(true);
    try {
      const search = agentSearch.trim() || undefined;
      const first = await api.get(`${ROOT}/agents`, { params: { page: 1, limit: 100, search, sort: agentSort } });
      const allAgents = [...(first.data.data || [])];
      for (let pageNumber = 2; pageNumber <= (first.data.pages || 0); pageNumber += 1) {
        const { data } = await api.get(`${ROOT}/agents`, { params: { page: pageNumber, limit: 100, search, sort: agentSort } });
        allAgents.push(...(data.data || []));
      }
      const rows = allAgents.flatMap((agent) => {
        const phonesHeld = agent.phonesHeld || [];
        const base = [agent.name, agent.externalAgentId || agent.id, agent.agentCode || agent.loginName || agent.agentId, agent.phoneNumber, agent.businessName, agent.territory?.name, agent.sector?.name, personName(agent.champion), agent.phoneCount, agent.allocationLimit];
        return phonesHeld.length
          ? phonesHeld.map((phone) => [...base, modelName(phone.model), phone.serialNumber, phone.imei, phone.imei2])
          : [[...base, '', '', '', '']];
      });
      saveCsv('macye-macye-agent-phone-list.csv', [
        ['Agent', 'Agent ID', 'Agent code / login', 'Phone number', 'Business', 'District', 'Sector', 'Assigned Champion', 'Phone count', 'Agent limit', 'Phone model', 'Serial number', 'IMEI 1', 'IMEI 2'],
        ...rows,
      ]);
      addToast(`Downloaded phone details for ${allAgents.length.toLocaleString()} Agents.`);
    } catch (err) { addToast(err.response?.data?.error || 'Agent phone list could not be downloaded.', 'error'); }
    finally { setExportingAgents(false); }
  };

  const matchingRecipients = users.filter((person) => {
    const query = recipientSearch.trim().toLowerCase();
    if (!query) return false;
    return [personName(person), person.email, person.phoneNumber, person.role].some((value) => String(value || '').toLowerCase().includes(query));
  });
  const matchingTransfers = transfers.filter((transfer) => {
    const query = transferSearch.trim().toLowerCase();
    if (!query) return true;
    const phoneText = (transfer.items || []).flatMap(({ phone }) => [phone.serialNumber, phone.imei, phone.imei2, phone.model?.brand, phone.model?.name]).join(' ');
    return [personName(transfer.senderUser), personName(transfer.recipientUser), personName(transfer.requestedBy), transfer.recipientMoolaAgent?.name, transfer.recipientMoolaAgent?.loginName, transfer.recipientAgent?.name, transfer.recipientAgent?.agentId, transfer.status, phoneText].some((value) => String(value || '').toLowerCase().includes(query));
  });
  const sortedChampions = useMemo(() => [...champions].sort((left, right) => {
    if (championSort === 'stock-desc') return Number(right.phoneCount || 0) - Number(left.phoneCount || 0) || personName(left.champion).localeCompare(personName(right.champion));
    if (championSort === 'stock-asc') return Number(left.phoneCount || 0) - Number(right.phoneCount || 0) || personName(left.champion).localeCompare(personName(right.champion));
    return personName(left.champion).localeCompare(personName(right.champion));
  }), [championSort, champions]);

  const statTiles = [
    ['Phones received', dashboard?.counts?.totalReceived, 'received'], ['Organization stock', dashboard?.counts?.organizationStock, 'organizationStock'],
    ['With TCs', dashboard?.counts?.assignedToTcs, 'assignedToTcs'], ['With Champions', dashboard?.counts?.assignedToChampions, 'assignedToChampions'],
    ['With Agents', dashboard?.counts?.assignedToAgents, 'assignedToAgents'], ['Sold', dashboard?.counts?.sold, 'sold'],
    ['Returned', dashboard?.counts?.returned, 'returned'], ['Damaged / lost', (dashboard?.counts?.damaged || 0) + (dashboard?.counts?.lost || 0), 'damagedLost'],
    ['Pending transfers', dashboard?.counts?.pendingTransfers, 'pendingTransfers'], ['Rejected transfers', dashboard?.counts?.rejectedTransfers, 'rejectedTransfers'],
  ].filter(([, value]) => value !== undefined);

  const tcStockTotal = tcOverviewRows.reduce((total, row) => total + Number(row.currentStock || 0), 0);

  useEffect(() => { if (!tabs.some((item) => item.id === tab)) setTab('overview'); }, [tab, tabs]);

  return <div className="page phone-distribution-page">
    <PageHeader title="Macye Macye Phone Distribution" subtitle="Track each phone from receipt through every handoff and its confirmed sale." actions={<button className="btn btn-secondary" onClick={async () => { await refresh(); if (isAdmin && tab === 'overview') await loadTcOverview().catch((err) => setTcOverviewError(err.response?.data?.error || 'Could not load TC stock and activity.')); }} disabled={loading}><RefreshCw size={16} />Refresh</button>} />
    <div className="phone-module-note"><Smartphone size={20} /><div><strong>Stock and distribution workspace</strong><span>Sales are recorded only when the connected sales system sends a confirmed sale event.</span></div></div>
    <nav className="phone-tabs" aria-label="Phone distribution pages">{tabs.map((item) => <button key={item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>{item.label}</button>)}</nav>
    {error && <div className="alert alert-error" role="alert">{error}<button className="btn btn-ghost btn-sm" onClick={() => refresh()}>Retry</button></div>}
    {loading && !dashboard ? <LoadingState type="cards" /> : <>
      {tab === 'overview' && <>
        <section className="phone-overview-intro"><div className="phone-overview-brand-mark"><Smartphone size={22} /></div><div><span className="section-kicker">MOOLA PLUS · STOCK CONTROL</span><h2>Phone stock at a glance</h2><p>Follow stock from the central store through each TC and Champion, with confirmed sales kept alongside current balances.</p></div>{isAdmin && <div className="phone-overview-summary"><span>{tcOverviewMeta.total.toLocaleString()} TCs</span><strong>{Number(dashboard?.counts?.sold || 0).toLocaleString()} confirmed sales</strong></div>}</section>
        <section className="surface-card phone-overview-filters"><label>Received from<input className="input" type="date" value={filters.fromDate} onChange={(event) => updateFilter('fromDate', event.target.value)} /></label><label>Received to<input className="input" type="date" value={filters.toDate} onChange={(event) => updateFilter('toDate', event.target.value)} /></label><label>Model<select className="input" value={filters.modelId} onChange={(event) => updateFilter('modelId', event.target.value)}><option value="">All models</option>{models.map((model) => <option key={model.id} value={model.id}>{modelName(model)}</option>)}</select></label></section>
        <section className="phone-stat-grid">{statTiles.map(([label, value, metric], index) => isAdmin
          ? <button type="button" className={`phone-stat phone-stat-${index % 5} phone-stat-clickable`} key={label} onClick={() => openDashboardDetail(metric, label)} aria-label={`Open ${label.toLowerCase()} details`}><span>{label}</span><strong>{Number(value || 0).toLocaleString()}</strong><small>View records</small></button>
          : <article className={`phone-stat phone-stat-${index % 5}`} key={label}><span>{label}</span><strong>{Number(value || 0).toLocaleString()}</strong></article>)}</section>
        {isAdmin && <section className="surface-card phone-panel phone-tc-stock-card"><div className="phone-panel-heading"><div><span className="section-kicker">FIELD TEAM STOCK</span><h2>TC stock and sales</h2><p>Every TC is listed, including accounts with no phones in hand. Current balances are separate from completed activity.</p></div><span className="phone-count-chip">{tcStockTotal.toLocaleString()} phones held on this page</span></div>
          <div className="phone-tc-toolbar"><label className="phone-search"><Search size={17} /><input className="input" type="search" value={tcOverviewSearch} onChange={(event) => { setTcOverviewSearch(event.target.value); setTcOverviewPage(1); }} placeholder="Search TC name, username or email" /></label><span className="phone-result-count">{tcOverviewMeta.total.toLocaleString()} TCs</span></div>
          {tcOverviewError && <div className="phone-inline-error" role="alert">{tcOverviewError}<button className="btn btn-secondary btn-sm" onClick={() => loadTcOverview().catch((err) => setTcOverviewError(err.response?.data?.error || 'Could not load TC stock and activity.'))}>Retry</button></div>}
          <div className="table-scroll phone-tc-table-scroll"><table className="data-table phone-tc-stock-table"><thead><tr><th>Territory coordinator</th><th>TC stock</th><th>Champion stock</th><th>Sent to Champions</th><th>Sent to TCs</th><th>Sent to Agents</th><th>Sales by TC</th><th>Sales by Champions</th><th>Agent sales</th></tr></thead><tbody>{tcOverviewRows.map((tc) => <tr key={tc.id}><td><div className="phone-tc-person"><strong>{tc.name}</strong><small>@{tc.username} · {(tc.districts || []).join(', ') || 'No district assigned'}</small><span className={`phone-tc-account-state ${tc.isActive ? 'is-active' : ''}`}>{tc.isActive ? 'Active account' : 'Inactive account'}</span></div></td><td><strong className="phone-table-number">{tc.currentStock}</strong></td><td>{tc.championStock}</td><td>{tc.handoffs.toChampions}</td><td>{tc.handoffs.toTcs}</td><td>{tc.handoffs.toAgents}</td><td>{tc.sales.byTc}</td><td>{tc.sales.byChampions}</td><td>{tc.sales.byAgents}</td></tr>)}{!tcOverviewLoading && !tcOverviewRows.length && <tr><td colSpan="9"><EmptyState title="No TCs found" message={tcOverviewSearch ? 'Try another name, username or email.' : 'TC accounts will appear here when they are registered.'} /></td></tr>}</tbody></table>{tcOverviewLoading && <div className="phone-table-loading">Updating TC stock and sales…</div>}</div>
          <footer className="phone-table-footer"><span>Showing page {tcOverviewMeta.page} of {Math.max(tcOverviewMeta.pages, 1)} · Handoffs and sales are completed lifetime totals. Agent sales follow the accepted handoff record.</span><div><button className="btn btn-secondary btn-sm" disabled={tcOverviewMeta.page <= 1 || tcOverviewLoading} onClick={() => setTcOverviewPage((value) => value - 1)}>Previous</button><button className="btn btn-secondary btn-sm" disabled={!tcOverviewMeta.pages || tcOverviewMeta.page >= tcOverviewMeta.pages || tcOverviewLoading} onClick={() => setTcOverviewPage((value) => value + 1)}>Next</button></div></footer>
        </section>}
        {isAdmin && <section className="surface-card phone-panel phone-recent-sales"><div className="phone-panel-heading"><div><span className="section-kicker">CONFIRMED SALES</span><h2>Recent phones sold</h2><p>Each phone appears once. Customer details come from the sale notification, and the lifecycle view shows every recorded handoff.</p></div><button className="btn btn-secondary btn-sm" onClick={() => openDashboardDetail('sold', 'Confirmed sales')}>View all sales</button></div>
          {recentSalesError && <div className="phone-inline-error" role="alert">{recentSalesError}<button className="btn btn-secondary btn-sm" onClick={() => loadRecentSales().catch((err) => setRecentSalesError(err.response?.data?.error || 'Could not load recent sales.'))}>Retry</button></div>}
          <div className="table-scroll"><table className="data-table"><thead><tr><th>Sold</th><th>Phone</th><th>Sold by</th><th>Customer</th><th>History</th></tr></thead><tbody>{recentSales.map((sale) => <tr key={sale.id}><td>{fmtDateTime(sale.soldAt)}</td><td><strong>{modelName(sale.phone?.model)}</strong><small>IMEI {sale.phone?.imei || '—'}</small></td><td><strong>{sale.seller?.name || 'Seller not recorded'}</strong><small>{sale.seller?.role?.replaceAll('_', ' ') || ''}</small></td><td><strong>{sale.customer?.name || 'Customer name not provided'}</strong><small>{sale.customer?.msisdn || 'Phone number not provided'}</small></td><td><button className="btn btn-secondary btn-sm" onClick={() => openPhoneHistory(sale.phoneId)}>View lifecycle</button></td></tr>)}{!recentSales.length && <tr><td colSpan="5"><EmptyState title="No confirmed sales yet" message="Confirmed sales and their customer details will appear here once the sales system completes a notification." /></td></tr>}</tbody></table></div>
        </section>}
        <section className="phone-overview-grid">
          <article className="surface-card phone-panel"><div className="phone-panel-heading"><div><span className="section-kicker">STOCK BREAKDOWN</span><h2>Phones by model</h2></div><button className="btn btn-secondary btn-sm" onClick={() => setTab('inventory')}>Open inventory</button></div>
            {dashboard?.byModel?.length ? <div className="phone-breakdown">{dashboard.byModel.map((item) => <div key={item.modelId}><span>{item.model}</span><strong>{item.phones}</strong></div>)}</div> : <p className="phone-empty-inline">No phones have been received yet.</p>}
          </article>
          {isAdmin && <article className="surface-card phone-panel"><div className="phone-panel-heading"><div><span className="section-kicker">CURRENT ALLOCATION</span><h2>Where stock is held</h2><p>A quick split of phones currently assigned across the distribution network.</p></div></div>
            <div className="phone-holder-groups">{[['TCs', dashboard?.byHolder?.tcs], ['Champions', dashboard?.byHolder?.champions], ['Agents', dashboard?.byHolder?.agents]].map(([label, rows]) => <div key={label}><h3>{label}</h3>{rows?.length ? rows.slice(0, 8).map((person) => <p key={person.id}><span>{person.name || personName(person)}</span><strong>{person.phones}</strong></p>) : <small>No phones assigned</small>}</div>)}</div>
          </article>}
        </section>
        <section className="surface-card phone-panel phone-quick-actions"><div><h2>Stock actions</h2><p>Register incoming phones, inspect each phone’s movement history, or send stock to an authorized recipient.</p></div><div><button className="btn btn-secondary" onClick={() => setTab('inventory')}>Open inventory</button>{isAdmin && <button className="btn btn-primary" onClick={() => setTab('receive')}><Plus size={16} />Record a receipt</button>}</div></section>
        <section className="surface-card phone-panel">
          <div className="phone-panel-heading"><div><span className="section-kicker">MOOLA PLUS NETWORK</span><h2>{isAdmin ? 'Moola Plus phone distribution' : 'Moola Plus agents in your assigned area'}</h2><p>Only eligible Moola Plus agents can receive phone stock. Their current assigned phones are listed here.</p></div><button className="btn btn-secondary btn-sm" onClick={() => setTab('inventory')}>View assigned phones</button></div>
          <div className="phone-agent-toolbar">
            <label className="phone-search"><Search size={17} /><input className="input" type="search" placeholder="Search name, agent ID, code/login, phone or sector" value={agentSearch} onChange={(event) => { setAgentSearch(event.target.value); setAgentPage(1); }} /></label>
            <select className="input phone-sort-select" value={agentSort} onChange={(event) => setAgentSort(event.target.value)} aria-label="Sort Moola Plus agents"><option value="name">Sort by name</option><option value="stock-desc">Most phones first</option><option value="stock-asc">Fewest phones first</option></select>
            <span className="phone-result-count">{agentTotal.toLocaleString()} Agents</span>
            <button className="btn btn-secondary btn-sm" onClick={downloadAgentPhoneList} disabled={!agentTotal || exportingAgents}><Download size={15} />{exportingAgents ? 'Preparing CSV…' : 'Download agent phone list'}</button>
          </div>
          <div className="phone-agent-directory">
            {agents.map((agent) => <article key={agent.id}>
              <div><strong>{agent.name}</strong><span>ID: {agent.externalAgentId || agent.id} · Code/login: {agent.agentCode || agent.loginName || agent.agentId}{agent.businessName ? ` · ${agent.businessName}` : ''}</span><small>{agent.territory?.name || 'Assigned district'}{agent.sector?.name ? ` · ${agent.sector.name}` : ''}{agent.champion ? ` · Champion: ${personName(agent.champion)}` : ''}</small>
                <div className="phone-agent-held-list">{agent.phonesHeld?.length ? agent.phonesHeld.map((phone) => <span key={phone.id}>{modelName(phone.model)} · {phone.serialNumber || `IMEI …${String(phone.imei || '').slice(-4)}`}</span>) : <span>No phones assigned</span>}</div>
              </div><span className="phone-allocation-count">{agent.phoneCount} / {agent.allocationLimit} phones</span>
            </article>)}
            {!agents.length && <EmptyState title={agentsLoading ? 'Loading Agents…' : 'No active Agents found'} message={agentSearch ? 'Try a different search.' : 'When active Agents are available in your assignment, they will appear here.'} />}
          </div>
          <footer className="phone-table-footer"><span>Page {agentPage} of {Math.max(agentPages, 1)}</span><div><button className="btn btn-secondary btn-sm" disabled={agentPage <= 1 || agentsLoading} onClick={() => setAgentPage((value) => value - 1)}>Previous</button><button className="btn btn-secondary btn-sm" disabled={!agentPages || agentPage >= agentPages || agentsLoading} onClick={() => setAgentPage((value) => value + 1)}>Next</button></div></footer>
        </section>
      </>}

      {tab === 'inventory' && <>
        <section className="surface-card phone-filter-panel">
          <label className="phone-search"><Search size={17} /><input className="input" type="search" placeholder="Search serial, IMEI, model or holder" value={filters.search} onChange={(event) => updateFilter('search', event.target.value)} /></label>
          <select className="input" value={filters.status} onChange={(event) => updateFilter('status', event.target.value)}><option value="">All phone statuses</option>{STATUS.map((item) => <option key={item} value={item}>{item.replaceAll('_', ' ')}</option>)}</select>
          <select className="input" value={filters.modelId} onChange={(event) => updateFilter('modelId', event.target.value)}><option value="">All models</option>{models.map((model) => <option key={model.id} value={model.id}>{modelName(model)}</option>)}</select>
          {isAdmin && <select className="input" value={filters.holderRole} onChange={(event) => { setFilters((current) => ({ ...current, holderRole: event.target.value, holderUserId: '', agentId: '' })); setPage(1); }}><option value="">All holders</option><option value="ORGANIZATION">Organization stock</option><option value="TC">TCs</option><option value="PHONE_CHAMPION">Champions</option><option value="AGENT">Agents</option></select>}
          {((isAdmin && filters.holderRole === 'AGENT') || !isAdmin) && <><label className="phone-search"><Search size={17} /><input className="input" type="search" placeholder="Search agent name, ID or code" value={agentFilterSearch} onChange={(event) => setAgentFilterSearch(event.target.value)} /></label><select className="input" value={filters.agentId} onChange={(event) => updateFilter('agentId', event.target.value)}><option value="">{agentFilterSearch.trim().length < 2 ? 'Type 2+ characters to find an agent' : 'All matching agents'}</option>{agentFilterOptions.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · ID {agent.externalAgentId || agent.id} · Code {agent.agentCode || agent.agentId} · {agent.territory?.name || 'District'}{agent.sector?.name ? ` / ${agent.sector.name}` : ''}</option>)}</select></>}
          {isAdmin && ['TC', 'PHONE_CHAMPION'].includes(filters.holderRole) && <select className="input" value={filters.holderUserId} onChange={(event) => updateFilter('holderUserId', event.target.value)}><option value="">All {filters.holderRole === 'TC' ? 'TCs' : 'Champions'}</option>{users.filter((item) => item.role === filters.holderRole).map((person) => <option key={person.id} value={person.id}>{personName(person)}</option>)}</select>}
          <label className="phone-date">Received from<input className="input" type="date" value={filters.fromDate} onChange={(event) => updateFilter('fromDate', event.target.value)} /></label>
          <label className="phone-date">Received to<input className="input" type="date" value={filters.toDate} onChange={(event) => updateFilter('toDate', event.target.value)} /></label>
          <select className="input" value={filters.transferStatus} onChange={(event) => updateFilter('transferStatus', event.target.value)}><option value="">All transfer states</option>{TRANSFER_STATUS.map((item) => <option key={item} value={item}>{item}</option>)}</select>
          <span className="phone-result-count">{inventoryMeta.total.toLocaleString()} phones</span>
          <button className="btn btn-secondary" onClick={downloadInventory} disabled={!inventory.length}><Download size={15} />Download page CSV</button>
        </section>
        {selectedPhones.length > 0 && <form className="surface-card phone-transfer-compose" onSubmit={submitTransfer}>
          <div><span className="section-kicker">NEW HANDOFF</span><h2>{selectedPhones.length} selected phone{selectedPhones.length === 1 ? '' : 's'}</h2><p>{isAdmin ? 'Central stock sent to a TC or Phone Champion requires recipient acceptance.' : 'Agent handoffs are recorded as confirmed by you; handoffs to a Champion require that Champion to accept.'}</p></div>
          <div className="phone-compose-fields">
            <label>Search recipient<input className="input" type="search" value={recipientSearch} onChange={(event) => { setRecipientSearch(event.target.value); setRecipient(''); }} placeholder={isAdmin ? 'Search TC or Champion name, phone or email' : 'Search Moola Plus name, agent ID or code; Champions listed too'} /></label>
            <label>Recipient<select className="input" required value={recipient} onChange={(event) => setRecipient(event.target.value)}><option value="">{recipientSearch.trim().length < 2 ? 'Type at least 2 characters' : 'Choose a matching recipient'}</option>{isAdmin ? matchingRecipients.filter((person) => ['TC', 'PHONE_CHAMPION'].includes(person.role)).map((person) => <option key={person.id} value={person.id}>{personName(person)} · {person.role === 'TC' ? 'TC' : 'Champion'} · {person.phoneNumber || person.email}</option>) : <>{recipientAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name} · ID {agent.externalAgentId || agent.id} · Code {agent.agentCode || agent.agentId} · {agent.territory?.name || 'District'}{agent.sector?.name ? ` / ${agent.sector.name}` : ''} · {agent.phoneCount}/{agent.allocationLimit} phones</option>)}{isTc && matchingRecipients.filter((person) => person.role === 'PHONE_CHAMPION').map((person) => <option key={person.id} value={`user:${person.id}`}>{personName(person)} · Champion · {person.phoneNumber || person.email}</option>)}</>}</select></label>
            <label>Reason / handoff note<input className="input" maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Optional reference or handoff notes" /></label>
            <button className="btn btn-primary" disabled={working || !recipient}><ArrowLeftRight size={16} />{working ? 'Submitting…' : 'Submit handoff'}</button>
            <button type="button" className="btn btn-ghost" onClick={() => setSelectedPhones([])}>Clear selection</button>
          </div>
        </form>}
        <section className="surface-card phone-table-card"><div className="table-scroll"><table className="data-table phone-inventory-table"><thead><tr><th>{isAdmin ? 'Select' : 'Select'}</th><th>Phone</th><th>Model</th><th>Status</th><th>Current holder</th><th>Received</th><th>Actions</th></tr></thead><tbody>
          {inventory.map((phone) => <tr key={phone.id}>
            <td><input type="checkbox" aria-label={`Select ${phone.serialNumber || phone.imei}`} disabled={!canSelectPhone(phone)} checked={selectedPhones.includes(phone.id)} onChange={(event) => setSelectedPhones((items) => event.target.checked ? [...items, phone.id] : items.filter((id) => id !== phone.id))} /></td>
            <td><strong>{phone.serialNumber || 'No serial'}</strong><small>IMEI {phone.imei || '—'}{phone.imei2 ? ` · ${phone.imei2}` : ''}</small>{phone.pendingTransfer && <StatusPill state="pending">Transfer {phone.pendingTransfer.status.toLowerCase()}</StatusPill>}</td>
            <td>{phone.model?.imagePath || phone.model?.imageUrl ? <img className="phone-model-thumb" src={phone.model.imagePath || phone.model.imageUrl} alt="" /> : <span className="phone-model-placeholder"><Smartphone size={16} /></span>}<span>{modelName(phone.model)}</span></td>
            <td><StatusPill state={phone.status}>{phone.status}</StatusPill></td><td>{holderName(phone)}{phone.holderUser?.role && <small>{phone.holderUser.role.replace('PHONE_', '')}</small>}{phone.holderMoolaAgent?.loginName && <small>{phone.holderMoolaAgent.loginName} · Moola Plus</small>}{phone.holderAgent?.agentId && <small>{phone.holderAgent.agentId}</small>}</td><td>{fmtDate(phone.receivedAt)}</td>
            <td className="phone-row-actions"><button className="btn btn-secondary btn-sm" onClick={() => openHistory(phone)}><History size={14} />History</button>{isAdmin && <select className="input phone-status-action" aria-label="Change phone status" value="" onChange={(event) => { if (event.target.value) updatePhoneStatus(phone, event.target.value); }}><option value="">Status…</option>{['RETURNED', 'DAMAGED', 'LOST', 'UNDER_INVESTIGATION'].map((item) => <option key={item} value={item}>{item.replaceAll('_', ' ')}</option>)}{['RETURNED', 'DAMAGED', 'UNDER_INVESTIGATION'].includes(phone.status) && <option value="AVAILABLE">Mark available</option>}</select>}</td>
          </tr>)}
          {!inventory.length && <tr><td colSpan="7"><EmptyState title="No phones found" message="Try changing the filters, or record incoming stock." /></td></tr>}
        </tbody></table></div><footer className="phone-table-footer"><span>Page {inventoryMeta.page} of {Math.max(inventoryMeta.pages, 1)}</span><div><button className="btn btn-secondary btn-sm" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>Previous</button><button className="btn btn-secondary btn-sm" disabled={page >= inventoryMeta.pages} onClick={() => setPage((value) => value + 1)}>Next</button></div></footer></section>
      </>}

      {tab === 'transfers' && <section className="surface-card phone-table-card"><div className="phone-panel-heading phone-transfer-filter"><div><span className="section-kicker">AUDITABLE STOCK MOVES</span><h2>Transfer requests and completed handoffs</h2><p>Search Agent, initiator or either IMEI to find a specific handoff.</p></div><input className="input" type="search" value={transferSearch} onChange={(event) => setTransferSearch(event.target.value)} placeholder="Search name, Agent, IMEI" /><select className="input" value={transferStatus} onChange={(event) => setTransferStatus(event.target.value)}><option value="">All statuses</option>{TRANSFER_STATUS.map((item) => <option key={item} value={item}>{item}</option>)}</select></div><div className="phone-transfer-list">
        {matchingTransfers.map((transfer) => { const agentRecipient = transfer.recipientMoolaAgent || transfer.recipientAgent; const agentHolderId = transfer.recipientMoolaAgentId || transfer.recipientAgentId; return <article className="phone-transfer-card" key={transfer.id}><div className="phone-transfer-card-top"><div><StatusPill state={transfer.status}>{transfer.status}</StatusPill><span>{fmtDateTime(transfer.requestedAt)}</span></div><strong>{transfer.items?.length || 0} phone{transfer.items?.length === 1 ? '' : 's'}</strong></div><p><b>From:</b> {transfer.senderUser ? `${personName(transfer.senderUser)} (${transfer.senderUser.role})` : 'Organization stock'} <span>→</span> <b>To:</b> {agentRecipient ? `${agentRecipient.name} · ${agentRecipient.loginName || agentRecipient.agentId}` : personName(transfer.recipientUser)}</p><p><b>Initiated by:</b> {personName(transfer.requestedBy)}{transfer.reason ? ` · ${transfer.reason}` : ''}</p><div className="phone-transfer-items">{transfer.items?.map(({ phone }) => <span key={phone.id}>{phone.serialNumber || 'No serial'} · IMEI 1 {phone.imei || '—'} · IMEI 2 {phone.imei2 || '—'} · {modelName(phone.model)}{transfer.status === 'ACCEPTED' && agentHolderId && (phone.holderMoolaAgentId === agentHolderId || phone.holderAgentId === agentHolderId) && (isAdmin || transfer.requestedById === user?.id) && <button className="btn btn-secondary btn-sm" disabled={working} onClick={() => reverseTransfer(transfer, phone)}><ArrowLeftRight size={13} />Return this phone</button>}</span>)}</div>{transfer.status === 'PENDING' && transfer.recipientUserId === user?.id && <div className="phone-transfer-actions"><button className="btn btn-primary btn-sm" disabled={working} onClick={() => decideTransfer(transfer, 'accept')}><Check size={14} />Accept</button><button className="btn btn-secondary btn-sm" disabled={working} onClick={() => decideTransfer(transfer, 'reject')}>Reject</button></div>}{transfer.status === 'PENDING' && transfer.requestedById === user?.id && <div className="phone-transfer-actions"><button className="btn btn-secondary btn-sm" disabled={working} onClick={() => decideTransfer(transfer, 'cancel')}>Cancel request</button></div>}</article>; })}
        {!matchingTransfers.length && <EmptyState title="No transfers found" message="No transfer matches the current filters. Search by the full IMEI if you are checking a specific phone." />}
      </div></section>}

      {tab === 'receive' && isAdmin && <form className="surface-card phone-form-panel" onSubmit={submitReceipt}><div className="phone-panel-heading"><div><span className="section-kicker">STOCK INTAKE</span><h2>Record phones received</h2><p>Register both 15-digit IMEI numbers for every device. The camera reads the printed digits below each barcode; duplicate identifiers are rejected.</p></div><span className="phone-count-chip">{receiptForm.phones.length} device{receiptForm.phones.length === 1 ? '' : 's'}</span></div><div className="phone-form-grid"><label>Supplying company<input className="input" value={receiptForm.supplier} onChange={(event) => setReceiptForm({ ...receiptForm, supplier: event.target.value })} required maxLength={180} /></label><label>Date received<input className="input" type="date" value={receiptForm.receivedAt} onChange={(event) => setReceiptForm({ ...receiptForm, receivedAt: event.target.value })} required /></label><label>Receipt / delivery reference<input className="input" value={receiptForm.reference} onChange={(event) => setReceiptForm({ ...receiptForm, reference: event.target.value })} maxLength={180} /></label><label>Notes<input className="input" value={receiptForm.notes} onChange={(event) => setReceiptForm({ ...receiptForm, notes: event.target.value })} maxLength={2000} /></label></div>
        <div className="phone-intake-list">{receiptForm.phones.map((phone, index) => <div className="phone-intake-row" key={phone.key}><b>{index + 1}</b><label>Model<select className="input" value={phone.modelId} onChange={(event) => setPhoneRow(phone.key, 'modelId', event.target.value)} required><option value="">Choose model</option>{models.filter((model) => model.isActive).map((model) => <option value={model.id} key={model.id}>{modelName(model)}</option>)}</select></label>{['imei', 'imei2'].map((field) => <label key={field}>IMEI {field === 'imei' ? '1' : '2'}<span className="phone-scan-input"><input className="input" value={phone[field]} onChange={(event) => setPhoneRow(phone.key, field, event.target.value.replace(/\D/g, '').slice(0, 15))} placeholder="Required · 15 digits" required type="text" inputMode="numeric" autoComplete="off" maxLength={15} pattern="[0-9]{15}" title="Enter a valid 15-digit IMEI." /><button type="button" title={`Read printed IMEI ${field === 'imei' ? '1' : '2'} with camera`} aria-label={`Read IMEI ${field === 'imei' ? '1' : '2'} with camera`} onClick={() => setScanTarget({ rowKey: phone.key, field })}><Camera size={16} /></button></span></label>)}<button type="button" className="btn btn-ghost btn-sm" disabled={receiptForm.phones.length === 1} onClick={() => setReceiptForm((current) => ({ ...current, phones: current.phones.filter((item) => item.key !== phone.key) }))}>Remove</button></div>)}</div>
        <div className="phone-form-actions"><button type="button" className="btn btn-secondary" onClick={() => setReceiptForm((current) => ({ ...current, phones: [...current.phones, newPhoneRow()] }))}><Plus size={15} />Add phone</button><span>Read the printed digits below each barcode or enter both IMEIs manually. Each number must pass the IMEI check digit.</span><button className="btn btn-primary" disabled={working || !models.length}><Package size={16} />{working ? 'Saving receipt…' : 'Record stock receipt'}</button></div>
      </form>}

      {tab === 'models' && isAdmin && <section className="phone-model-layout"><form className="surface-card phone-form-panel" onSubmit={submitModel}><span className="section-kicker">MODEL CATALOGUE</span><h2>{modelForm.id ? 'Edit phone model' : 'Register a phone model'}</h2><div className="phone-form-grid"><label>Brand<input className="input" value={modelForm.brand} onChange={(event) => setModelForm({ ...modelForm, brand: event.target.value })} required maxLength={100} /></label><label>Model name<input className="input" value={modelForm.name} onChange={(event) => setModelForm({ ...modelForm, name: event.target.value })} required maxLength={160} /></label><label className="phone-form-wide">Description<textarea className="input" value={modelForm.description} onChange={(event) => setModelForm({ ...modelForm, description: event.target.value })} rows="3" maxLength={1000} /></label><label className="phone-form-wide">Image URL (optional)<input className="input" type="url" placeholder="https://…" value={modelForm.imageUrl} onChange={(event) => setModelForm({ ...modelForm, imageUrl: event.target.value })} /></label></div><div className="phone-form-actions"><button className="btn btn-primary" disabled={working}>{modelForm.id ? 'Save model' : 'Create model'}</button>{modelForm.id && <button type="button" className="btn btn-secondary" onClick={() => setModelForm({ id: '', brand: '', name: '', description: '', imageUrl: '' })}>Cancel edit</button>}</div></form>
        <section className="surface-card phone-panel"><h2>Available models</h2><div className="phone-model-list">{models.map((model) => <article key={model.id}><div className="phone-model-photo">{model.imagePath || model.imageUrl ? <img src={model.imagePath || model.imageUrl} alt="" /> : <Smartphone size={22} />}</div><div className="phone-model-copy"><strong>{modelName(model)}</strong><span>{model.description || `${model._count?.phones || 0} phones registered`}</span><StatusPill state={model.isActive ? 'available' : 'inactive'}>{model.isActive ? 'Active' : 'Inactive'}</StatusPill></div><label className="phone-upload-btn"><Upload size={15} />Upload image<input type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => uploadModelImage(model.id, event.target.files?.[0])} /></label><button className="btn btn-secondary btn-sm" onClick={() => setModelForm({ id: model.id, brand: model.brand, name: model.name, description: model.description || '', imageUrl: model.imageUrl || '' })}>Edit</button><button className="btn btn-secondary btn-sm" onClick={async () => { try { await api.patch(`${ROOT}/models/${model.id}`, { isActive: !model.isActive }); await loadLookups(); } catch (err) { addToast(err.response?.data?.error || 'Model update failed.', 'error'); } }}>{model.isActive ? 'Deactivate' : 'Activate'}</button></article>)}{!models.length && <EmptyState title="No models yet" message="Create a phone model before recording stock." />}</div></section></section>}

      {tab === 'champions' && (isAdmin || isTc) && <section className="phone-model-layout"><form className="surface-card phone-form-panel" onSubmit={submitChampion}><span className="section-kicker">CHAMPION ACCESS</span><h2>Register or assign a Champion</h2><p>New accounts receive an email with the sign-in link and a temporary password. It expires after 24 hours.</p>{isAdmin && <label>Managing TC<select className="input" value={selectedTcId} onChange={(event) => { setSelectedTcId(event.target.value); setSelectedDistrictId(''); setChampionForm((current) => ({ ...current, territoryId: '' })); }} required><option value="">Choose a TC</option>{users.filter((person) => person.role === 'TC').map((person) => <option key={person.id} value={person.id}>{personName(person)}</option>)}</select></label>}<div className="phone-form-grid"><label>First name<input className="input" value={championForm.firstName} onChange={(event) => setChampionForm({ ...championForm, firstName: event.target.value })} required /></label><label>Last name<input className="input" value={championForm.lastName} onChange={(event) => setChampionForm({ ...championForm, lastName: event.target.value })} required /></label><label>Email<input className="input" type="email" value={championForm.email} onChange={(event) => setChampionForm({ ...championForm, email: event.target.value })} required /></label><label>Phone number<input className="input" type="tel" value={championForm.phoneNumber} onChange={(event) => setChampionForm({ ...championForm, phoneNumber: event.target.value })} /></label><label className="phone-form-wide">District<select className="input" value={selectedDistrictId} onChange={(event) => { setSelectedDistrictId(event.target.value); setChampionForm((current) => ({ ...current, territoryId: '' })); }} required disabled={isAdmin && !selectedTcId}><option value="">Choose an assigned district</option>{districts.map((district) => <option key={district.id} value={district.id}>{district.name}</option>)}</select></label><label className="phone-form-wide">Sector<select className="input" value={championForm.territoryId} onChange={(event) => setChampionForm({ ...championForm, territoryId: event.target.value })} required disabled={!selectedDistrictId}><option value="">{selectedDistrictId ? 'Choose a sector in this district' : 'Choose a district first'}</option>{territories.map((territory) => <option key={territory.id} value={territory.id}>{territory.name}</option>)}</select></label></div><button className="btn btn-primary" disabled={working || (isAdmin && !selectedTcId) || !selectedDistrictId || !championForm.territoryId}><ShieldCheck size={16} />{working ? 'Saving…' : 'Save Champion assignment'}</button></form>
        <section className="surface-card phone-panel"><div className="phone-panel-heading"><div><span className="section-kicker">ASSIGNMENT DIRECTORY</span><h2>Champions</h2></div><label className="phone-sort-control">Sort<select className="input" value={championSort} onChange={(event) => setChampionSort(event.target.value)} aria-label="Sort Champions"><option value="name">Name</option><option value="stock-desc">Most phones</option><option value="stock-asc">Fewest phones</option></select></label></div><div className="phone-champion-list">{sortedChampions.map((item) => <article key={item.id}><div className="phone-person-avatar">{item.champion.firstName?.[0]}{item.champion.lastName?.[0]}</div><div><strong>{personName(item.champion)}</strong><span>{item.champion.phoneNumber || item.champion.email} · {item.territory.name}</span><small>Managed by {personName(item.tc)} · {item.champion.isActive ? 'Account active' : 'Account inactive'} · {item.phoneCount || 0} phones held</small></div><StatusPill state={item.isActive ? 'available' : 'inactive'}>{item.isActive ? 'Assigned' : 'Ended'}</StatusPill>{item.isActive && (isAdmin || item.tcId === user?.id) && <><button className="btn btn-secondary btn-sm" onClick={() => setOneTimePassword({ username: item.champion.username, email: item.champion.email, password: null, expiresAt: null, emailSent: false, accountCreated: false, assignmentId: item.id })}>Reset credentials</button><button className="btn btn-secondary btn-sm" onClick={async () => { try { await api.post(`${ROOT}/champions/${item.id}/deactivate`, {}); addToast('Champion assignment ended.'); await refresh(); } catch (err) { addToast(err.response?.data?.error || 'Assignment could not be ended.', 'error'); } }}>End assignment</button></>}</article>)}{!champions.length && <EmptyState title="No Champions assigned" message="Register a Champion to enable stock transfers to them." />}</div></section></section>}

      {tab === 'audit' && isAdmin && <section className="surface-card phone-table-card"><div className="phone-panel-heading"><div><span className="section-kicker">ACCOUNTABILITY</span><h2>Phone distribution audit trail</h2><p>Latest 100 matching events, including receipts, transfers, status changes and model updates.</p></div><button className="btn btn-secondary" onClick={() => saveCsv('macye-macye-audit.csv', [['Date', 'Actor', 'Action', 'Resource', 'Record ID'], ...audit.map((item) => [item.createdAt, personName(item.actor), item.action, item.resourceType, item.resourceId])])}><Download size={15} />Export</button></div><div className="phone-audit-filters"><input className="input" type="search" placeholder="Search action, person or record ID" value={auditFilters.search} onChange={(event) => setAuditFilters({ ...auditFilters, search: event.target.value })} /><select className="input" value={auditFilters.action} onChange={(event) => setAuditFilters({ ...auditFilters, action: event.target.value })}><option value="">All actions</option>{['PHONE_STOCK_RECEIVED', 'PHONE_MODEL_CREATED', 'PHONE_MODEL_UPDATED', 'PHONE_CHAMPION_ASSIGNED', 'PHONE_CHAMPION_UNASSIGNED', 'PHONE_CHAMPION_CREDENTIALS_RESET', 'PHONE_TRANSFER_REQUESTED', 'PHONE_TRANSFER_ACCEPTED', 'PHONE_TRANSFER_REJECTED', 'PHONE_TRANSFER_CANCELLED', 'PHONE_TRANSFER_REVERSED', 'PHONE_DISTRIBUTED_TO_AGENT', 'PHONE_SOLD_EXTERNALLY', 'PHONE_RETURNED', 'PHONE_DAMAGED', 'PHONE_LOST', 'PHONE_UNDER_INVESTIGATION', 'PHONE_AVAILABLE'].map((action) => <option key={action}>{action}</option>)}</select><label>From<input className="input" type="date" value={auditFilters.fromDate} onChange={(event) => setAuditFilters({ ...auditFilters, fromDate: event.target.value })} /></label><label>To<input className="input" type="date" value={auditFilters.toDate} onChange={(event) => setAuditFilters({ ...auditFilters, toDate: event.target.value })} /></label><button className="btn btn-secondary" onClick={() => setAuditQuery(auditFilters)}><RefreshCw size={15} />Apply</button></div><div className="table-scroll"><table className="data-table"><thead><tr><th>Date and time</th><th>Actor</th><th>Action</th><th>Record</th><th>Reference</th></tr></thead><tbody>{audit.map((item) => <tr key={item.id}><td>{fmtDateTime(item.createdAt)}</td><td>{personName(item.actor)}</td><td><StatusPill state="assigned">{item.action}</StatusPill></td><td>{item.resourceType}</td><td>{item.resourceId || '—'}</td></tr>)}{!audit.length && <tr><td colSpan="5"><EmptyState title="No audit entries" message="No events match these filters." /></td></tr>}</tbody></table></div></section>}
    </>}

    {dashboardDetail && <div className="phone-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDashboardDetail(null); }}><section className="phone-modal phone-dashboard-detail-modal" role="dialog" aria-modal="true" aria-labelledby="dashboard-detail-title"><header><div><span className="section-kicker">STOCK ACTIVITY</span><h2 id="dashboard-detail-title">{dashboardDetail.label}</h2><p>{Number(dashboardDetail.total || 0).toLocaleString()} matching records · latest activity first</p></div><button className="btn btn-ghost btn-sm" onClick={() => setDashboardDetail(null)} aria-label="Close details"><X size={18} /></button></header>
      {dashboardDetail.error && <div className="phone-inline-error" role="alert">{dashboardDetail.error}<button className="btn btn-secondary btn-sm" onClick={() => openDashboardDetail(dashboardDetail.metric, dashboardDetail.label, dashboardDetail.page || 1)}>Retry</button></div>}
      {dashboardDetail.loading ? <div className="phone-table-loading">Loading records…</div> : <div className="table-scroll phone-detail-table-scroll"><table className="data-table"><thead>{dashboardDetail.metric === 'sold'
        ? <tr><th>Sale date</th><th>Phone</th><th>Sold by</th><th>Customer</th><th>Lifecycle</th></tr>
        : dashboardDetail.metric === 'pendingTransfers' || dashboardDetail.metric === 'rejectedTransfers'
          ? <tr><th>Requested</th><th>Transfer</th><th>From</th><th>To</th><th>Phones</th></tr>
          : <tr><th>Phone</th><th>Identifier</th><th>Holder</th><th>Status</th><th>History</th></tr>}</thead><tbody>{(dashboardDetail.data || []).map((item) => dashboardDetail.metric === 'sold'
          ? <tr key={item.id}><td>{fmtDateTime(item.soldAt)}<small>Sale {item.saleId || '—'}</small></td><td><strong>{modelName(item.phone?.model)}</strong><small>IMEI {item.phone?.imei || '—'}{item.phone?.imei2 ? ` · ${item.phone.imei2}` : ''}</small></td><td><strong>{item.seller?.name || 'Seller not recorded'}</strong><small>{item.seller?.role?.replaceAll('_', ' ') || ''}</small></td><td><strong>{item.customer?.name}</strong><small>{item.customer?.msisdn || 'Phone number not provided'}</small></td><td><button className="btn btn-secondary btn-sm" onClick={() => openPhoneHistory(item.phoneId)}>View lifecycle</button></td></tr>
          : item.kind === 'transfer'
            ? <tr key={item.id}><td>{fmtDateTime(item.requestedAt)}<small>{item.status}</small></td><td>{item.id}</td><td>{item.sender}</td><td>{item.recipient}</td><td>{item.phones.map((phone) => `${modelName(phone.model)} · ${phone.imei || phone.serialNumber || '—'}`).join(', ') || '—'}</td></tr>
            : <tr key={item.id}><td><strong>{modelName(item.model)}</strong><small>Received {fmtDate(item.receivedAt)}</small></td><td>IMEI {item.imei || '—'}<small>{item.imei2 ? `IMEI 2 ${item.imei2}` : item.serialNumber || ''}</small></td><td>{item.holder?.name || 'Organization stock'}<small>{item.holder?.role?.replaceAll('_', ' ') || ''}</small></td><td><StatusPill state={item.status}>{item.status}</StatusPill></td><td><button className="btn btn-secondary btn-sm" onClick={() => openPhoneHistory(item.id)}>View lifecycle</button></td></tr>)}
          {!dashboardDetail.data?.length && <tr><td colSpan="5"><EmptyState title="No records found" message="There are no matching records for this card and filter selection." /></td></tr>}</tbody></table></div>}
      <footer className="phone-table-footer"><span>Page {dashboardDetail.page || 1} of {Math.max(dashboardDetail.pages || 0, 1)}</span><div><button className="btn btn-secondary btn-sm" disabled={dashboardDetail.loading || (dashboardDetail.page || 1) <= 1} onClick={() => openDashboardDetail(dashboardDetail.metric, dashboardDetail.label, dashboardDetail.page - 1)}>Previous</button><button className="btn btn-secondary btn-sm" disabled={dashboardDetail.loading || !dashboardDetail.pages || dashboardDetail.page >= dashboardDetail.pages} onClick={() => openDashboardDetail(dashboardDetail.metric, dashboardDetail.label, dashboardDetail.page + 1)}>Next</button></div></footer>
    </section></div>}
    {history && <div className="phone-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setHistory(null); }}><section className="phone-modal" role="dialog" aria-modal="true" aria-labelledby="history-title"><header><div><span className="section-kicker">PHONE LIFECYCLE</span><h2 id="history-title">{modelName(history.phone.model)}</h2><p>{history.phone.serialNumber || '—'} · IMEI {history.phone.imei || '—'} · Current status: {history.phone.status}</p></div><button className="btn btn-ghost btn-sm" onClick={() => setHistory(null)} aria-label="Close history"><X size={18} /></button></header><div className="phone-history-list">{history.movements.map((move) => <article key={move.id}><span className="phone-history-dot" /><div><strong>{move.action.replaceAll('_', ' ')}</strong><time>{fmtDateTime(move.createdAt)}</time><p>{move.fromUser ? `From ${personName(move.fromUser)}` : move.fromAgent ? `From ${move.fromAgent.name}` : ''}{move.toUser ? ` → ${personName(move.toUser)}` : move.toAgent ? ` → ${move.toAgent.name}` : ''}</p>{move.notes && <small>{move.notes}</small>}</div><StatusPill state={move.newStatus}>{move.newStatus}</StatusPill></article>)}{!history.movements.length && <p>No recorded movements for this phone.</p>}</div></section></div>}
    {oneTimePassword && <div className="phone-modal-backdrop"><section className="phone-modal" role="dialog" aria-modal="true" aria-labelledby="temporary-password-title"><header><div><span className="section-kicker">CHAMPION SIGN-IN</span><h2 id="temporary-password-title">{oneTimePassword.password ? 'Save these credentials now' : 'This Champion already has an account'}</h2><p>{oneTimePassword.password ? (oneTimePassword.emailSent ? `Setup details were emailed to ${oneTimePassword.email}.` : `Email could not be delivered to ${oneTimePassword.email}; save and share these credentials securely.`) : 'The existing password is hidden. Generate a new 24-hour temporary password to give this Champion sign-in access.'}</p></div></header><div className="phone-credentials"><p><b>Username</b><code>{oneTimePassword.username || 'Not available'}</code></p><p><b>Email</b><code>{oneTimePassword.email}</code></p>{oneTimePassword.password && <><p><b>Temporary password</b><code>{oneTimePassword.password}</code></p><small>Expires {fmtDateTime(oneTimePassword.expiresAt)}. The Champion must change it on first sign-in.</small></>}</div><div className="phone-credential-actions">{oneTimePassword.password ? <><button className="btn btn-secondary" onClick={() => { navigator.clipboard?.writeText(`Username: ${oneTimePassword.username}\nEmail: ${oneTimePassword.email}\nTemporary password: ${oneTimePassword.password}`).catch(() => {}); addToast('Credentials copied when clipboard access is available.'); }}>Copy credentials</button><button className="btn btn-primary" onClick={() => setOneTimePassword(null)}>Close</button></> : <><button className="btn btn-secondary" onClick={() => setOneTimePassword(null)}>Close</button><button className="btn btn-primary" disabled={credentialWorking || !oneTimePassword.assignmentId} onClick={resetChampionCredentials}>{credentialWorking ? 'Generating…' : 'Generate temporary password'}</button></>}</div></section></div>}
    {scanTarget && <ScanCamera targetField={scanTarget.field} onClose={() => setScanTarget(null)} onDetected={(value) => setPhoneRow(scanTarget.rowKey, scanTarget.field, value)} />}
  </div>;
}
