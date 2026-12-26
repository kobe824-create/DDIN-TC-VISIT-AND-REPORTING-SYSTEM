import React, { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, CircleHelp, MapPin, Pencil, Plus, RefreshCw, Save, Trash2, X } from 'lucide-react';
import api from '../api';
import PageHeader from '../components/PageHeader';
import FormField from '../components/FormField';
import { ConfirmDialog, LoadingState } from '../components';

const emptyQuestion = () => ({ text: '', type: 'TEXT', section: 'DDIN', options: [] });
const hasChoiceOptions = (type) => type === 'MULTIPLE_CHOICE' || type === 'MULTI_SELECT';
const questionTypeLabel = (type) => type === 'MULTI_SELECT' ? 'Multiple choice · select all that apply' : type.replaceAll('_', ' ');

const normalizeQuestions = (schema) => {
  const questions = Array.isArray(schema) ? schema
    : Array.isArray(schema?.questions) ? schema.questions
      : Array.isArray(schema?.schema) ? schema.schema : [];
  return questions.map((item, index) => ({
    ...item,
    id: item.id || `question-${index + 1}`,
    order: item.order || index + 1,
    type: item.type || 'TEXT',
    section: item.section === 'IREMBO' ? 'IREMBO' : 'DDIN',
    required: item.section === 'IREMBO',
    options: Array.isArray(item.options) ? item.options : [],
  }));
};

export default function ConfigPage() {
  const [radius, setRadius] = useState(100);
  const [checklist, setChecklist] = useState([]);
  const [checklistUpdatedAt, setChecklistUpdatedAt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showEditor, setShowEditor] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [hasUnsavedListChanges, setHasUnsavedListChanges] = useState(false);
  const [question, setQuestion] = useState(emptyQuestion);
  const [deleteId, setDeleteId] = useState(null);
  const checklistUpdatedAtRef = useRef(null);

  const fetchSharedChecklist = () => api.get('/api/v1/config/checklist', {
    params: { refresh: Date.now() },
    headers: { 'Cache-Control': 'no-cache' },
  });

  const applySharedChecklist = (data) => {
    const questions = normalizeQuestions(data?.schema);
    const updatedAt = data?.updatedAt || null;
    setChecklist(questions);
    setChecklistUpdatedAt(updatedAt);
    checklistUpdatedAtRef.current = updatedAt;
    setHasUnsavedListChanges(false);
  };

  const load = async () => {
    setLoading(true); setError('');
    try {
      const [geofenceResult, checklistResult] = await Promise.allSettled([
        api.get('/api/v1/config/geofence'), fetchSharedChecklist(),
      ]);
      const failures = [];
      if (geofenceResult.status === 'fulfilled') setRadius(geofenceResult.value.data.radiusMeters || 100);
      else failures.push(geofenceResult.reason.response?.data?.error || 'Could not load GPS settings.');
      if (checklistResult.status === 'fulfilled') applySharedChecklist(checklistResult.value.data);
      else failures.push(checklistResult.reason.response?.data?.error || 'Could not load saved report questions.');
      if (failures.length) setError(failures.join(' '));
    } catch { setError('Could not load visit settings.'); }
    finally { setLoading(false); }
  };

  useEffect(() => { load(); }, []);

  const refreshChecklist = async () => {
    setError(''); setNotice('');
    try {
      const { data } = await fetchSharedChecklist();
      applySharedChecklist(data);
      setNotice('The latest shared visit questions have been loaded.');
    } catch (err) {
      setError(err.response?.data?.error || 'Could not load the saved shared questions.');
    }
  };

  useEffect(() => {
    let active = true;
    const refreshSharedChecklist = async () => {
      if (!active || loading || saving || showEditor || hasUnsavedListChanges || document.visibilityState === 'hidden') return;
      try {
        const { data } = await fetchSharedChecklist();
        if (active && data.updatedAt !== checklistUpdatedAtRef.current) applySharedChecklist(data);
      } catch { /* Keep the current shared template visible during a temporary connection issue. */ }
    };
    const interval = window.setInterval(refreshSharedChecklist, 20000);
    window.addEventListener('focus', refreshSharedChecklist);
    document.addEventListener('visibilitychange', refreshSharedChecklist);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshSharedChecklist);
      document.removeEventListener('visibilitychange', refreshSharedChecklist);
    };
  }, [loading, saving, showEditor, hasUnsavedListChanges]);

  const saveGeofence = async () => {
    const radiusMeters = Number(radius);
    if (!Number.isFinite(radiusMeters) || radiusMeters < 10 || radiusMeters > 5000) { setError('Enter a radius between 10 and 5,000 metres.'); return; }
    setSaving(true); setError(''); setNotice('');
    try { const { data } = await api.put('/api/v1/config/geofence', { radiusMeters }); setRadius(data.radiusMeters); setNotice('Geofence radius saved.'); }
    catch (err) { setError(err.response?.data?.error || 'Could not save geofence settings.'); }
    finally { setSaving(false); }
  };

  const saveChecklistOrder = async () => {
    setSaving(true); setError(''); setNotice('');
    try {
      const schema = checklist.map((item, index) => ({ ...item, order: index + 1 }));
      const { data } = await api.put('/api/v1/config/checklist', { schema, expectedUpdatedAt: checklistUpdatedAtRef.current });
      applySharedChecklist(data);
      setNotice('Question order and sections saved for all administrators and future visit reports.');
    } catch (err) {
      if (err.response?.status === 409 && err.response.data?.schema) {
        applySharedChecklist(err.response.data);
        setError('Another administrator updated the shared questions. The latest version is loaded; review it and reapply any order or section changes.');
      } else setError(err.response?.data?.error || 'Could not save the visit checklist.');
    } finally { setSaving(false); }
  };

  const beginAddQuestion = () => {
    setEditingId(null);
    setQuestion(emptyQuestion());
    setShowEditor(true);
    setError(''); setNotice('');
  };

  const beginEditQuestion = (item) => {
    setEditingId(item.id);
    setQuestion({ text: item.text, type: item.type, section: item.section, options: hasChoiceOptions(item.type) ? [...item.options] : [] });
    setShowEditor(true);
    setError(''); setNotice('');
  };

  const closeEditor = () => { setShowEditor(false); setEditingId(null); setQuestion(emptyQuestion()); };

  const setQuestionType = (type) => setQuestion((current) => ({
    ...current,
    type,
    options: hasChoiceOptions(type) ? (current.options.length ? current.options : ['', '']) : [],
  }));

  const updateOption = (index, value) => setQuestion((current) => ({
    ...current,
    options: current.options.map((option, optionIndex) => optionIndex === index ? value : option),
  }));

  const addOption = () => setQuestion((current) => current.options.length >= 20 ? current : ({ ...current, options: [...current.options, ''] }));

  const removeOption = (index) => setQuestion((current) => ({
    ...current,
    options: current.options.filter((_, optionIndex) => optionIndex !== index),
  }));

  const saveQuestion = async () => {
    if (!question.text.trim()) return;
    const options = hasChoiceOptions(question.type) ? question.options.map((option) => option.trim()).filter(Boolean) : [];
    if (hasChoiceOptions(question.type) && (options.length < 2 || options.length > 20 || new Set(options.map((option) => option.toLocaleLowerCase())).size !== options.length)) {
      setError('Add 2–20 different answer options before saving this choice question.');
      return;
    }
    setSaving(true); setError(''); setNotice('');
    const payload = { ...question, text: question.text.trim(), options };
    try {
      const response = editingId
        ? await api.put(`/api/v1/config/checklist/questions/${encodeURIComponent(editingId)}`, { question: payload })
        : await api.post('/api/v1/config/checklist/questions', { question: payload });
      applySharedChecklist(response.data);
      closeEditor();
      setNotice(editingId ? 'Question updated for all administrators and future visit reports.' : 'Question added to the shared template for all administrators and future visit reports.');
    } catch (err) {
      if (err.response?.data?.schema) applySharedChecklist(err.response.data);
      setError(err.response?.data?.error || 'Could not save this visit question.');
    } finally { setSaving(false); }
  };

  const deleteQuestion = async () => {
    if (!deleteId) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const { data } = await api.delete(`/api/v1/config/checklist/questions/${encodeURIComponent(deleteId)}`);
      applySharedChecklist(data);
      setDeleteId(null);
      setNotice('Question deleted from the shared template and future visit report forms. Previously submitted reports keep their saved answers.');
    } catch (err) {
      if (err.response?.data?.schema) applySharedChecklist(err.response.data);
      setError(err.response?.data?.error || 'Could not delete this visit question.');
    } finally { setSaving(false); }
  };

  const moveQuestion = (index, direction) => {
    const next = [...checklist]; const target = index + direction;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setChecklist(next);
    setHasUnsavedListChanges(true);
  };

  const changeQuestionSection = (id, section) => {
    setChecklist((items) => items.map((item) => item.id === id
      ? { ...item, section, required: section === 'IREMBO' }
      : item));
    setHasUnsavedListChanges(true);
  };

  const validOptionCount = question.options.map((option) => option.trim()).filter(Boolean).length;
  const optionValuesUnique = new Set(question.options.map((option) => option.trim().toLocaleLowerCase()).filter(Boolean)).size === validOptionCount;
  const canSaveQuestion = Boolean(question.text.trim()) && (!hasChoiceOptions(question.type) || (validOptionCount >= 2 && validOptionCount <= 20 && optionValuesUnique));

  if (loading) return <LoadingState message="Loading visit settings…" />;
  return <div className="config-page page">
    <PageHeader title="Visit settings" subtitle="Set the GPS verification radius and manage required IREMBO and optional DDIN report questions." />
    {error && <div className="alert alert-error" role="alert">{error}</div>}
    {notice && <div className="alert alert-success" role="status">{notice}</div>}
    <section className="config-layout">
      <article className="surface-card config-geofence-card"><div className="form-section-heading"><span className="detail-icon gps-icon"><MapPin size={17} /></span><div><h2>GPS geofence</h2><p>Maximum distance for a verified check-in.</p></div></div><div className="radius-input-row"><FormField.Input type="number" min="10" max="5000" label="Allowed radius (metres)" value={radius} onChange={(event) => setRadius(event.target.value)} /><span>m</span></div><div className="config-hint"><CircleHelp size={15} /><span>The Visits service calculates distance from device GPS to the agent’s registered coordinates. Non-verified readings are sent for review.</span></div><button className="btn btn-primary" onClick={saveGeofence} disabled={saving}><Save size={15} />{saving ? 'Saving…' : 'Save geofence'}</button></article>
      <article className="surface-card config-principle-card"><span className="section-kicker">VISIT INTEGRITY</span><h3>Location is collected at check-in</h3><p>Coordinators share GPS only as part of a visit. The system keeps the original agent location and visit coordinates with the report evidence.</p><div className="config-principle-foot">Radius changes are recorded in the audit trail.</div></article>
    </section>
    <section className="surface-card checklist-card">
      <div className="checklist-heading"><div><span className="section-kicker">REPORT TEMPLATE</span><h2>Visit report questions</h2><p>This is one shared template for all administrators. Changes apply to future visit reports; submitted reports keep their saved answers.</p></div><div className="checklist-heading-actions"><button className="btn btn-secondary btn-sm" onClick={refreshChecklist} disabled={saving || loading || hasUnsavedListChanges}><RefreshCw size={14} />Refresh</button><button className="btn btn-secondary btn-sm" onClick={beginAddQuestion} disabled={saving || hasUnsavedListChanges}><Plus size={14} />Add question</button></div></div>
      {hasUnsavedListChanges && <div className="config-hint" role="status">Save the current order and section changes before adding, editing, or deleting a question.</div>}
      {showEditor && <div className="add-question-panel">
        <FormField.Input label="Question" value={question.text} onChange={(event) => setQuestion({ ...question, text: event.target.value })} placeholder="What should the coordinator record?" />
        <FormField.Select label="Report section" value={question.section} onChange={(event) => setQuestion({ ...question, section: event.target.value })} options={[{ value: 'IREMBO', label: 'Section A · IREMBO · Required' }, { value: 'DDIN', label: 'Section B · DDIN · Optional' }]} />
        <FormField.Select label="Answer type" value={question.type} onChange={(event) => setQuestionType(event.target.value)} options={[{ value: 'TEXT', label: 'Written response' }, { value: 'NUMBER', label: 'Number' }, { value: 'YES_NO', label: 'Yes / No' }, { value: 'MULTIPLE_CHOICE', label: 'Choose one option' }, { value: 'MULTI_SELECT', label: 'Select all that apply' }]} />
        {hasChoiceOptions(question.type) && <div className="checklist-options-editor"><div className="checklist-options-heading"><strong>Answer options</strong><small>Add at least 2 different options; up to 20. {question.type === 'MULTI_SELECT' ? 'People answering the question can select more than one.' : 'People answering the question can select one.'}</small></div>{question.options.map((option, index) => <div className="checklist-option-row" key={`option-${index}`}><FormField.Input label={`Option ${index + 1}`} value={option} maxLength={100} onChange={(event) => updateOption(index, event.target.value)} placeholder={`Answer option ${index + 1}`} /><button className="delete-question" type="button" aria-label={`Remove option ${index + 1}`} onClick={() => removeOption(index)} disabled={question.options.length <= 2 || saving}><Trash2 size={15} /></button></div>)}<button className="btn btn-secondary btn-sm" type="button" onClick={addOption} disabled={question.options.length >= 20 || saving}><Plus size={14} />Add another option</button></div>}
        <div className="checklist-editor-actions"><button className="btn btn-secondary btn-sm" onClick={closeEditor} disabled={saving}><X size={14} />Cancel</button><button className="btn btn-primary btn-sm" onClick={saveQuestion} disabled={saving || !canSaveQuestion}><Save size={14} />{saving ? 'Saving…' : editingId ? 'Save changes' : 'Add question'}</button></div>
      </div>}
      {['IREMBO', 'DDIN'].map((section) => {
        const entries = checklist.map((item, index) => ({ item, index })).filter(({ item }) => (item.section || 'DDIN') === section);
        return <div className="checklist-section" key={section}><div className="checklist-section-heading"><div><h3>{section === 'IREMBO' ? 'Section A · IREMBO' : 'Section B · DDIN'}</h3><span>{section === 'IREMBO' ? 'Required questions' : 'Optional questions'}</span></div><strong>{entries.length}</strong></div>
          {entries.length ? <div className="checklist-items">{entries.map(({ item, index }, sectionIndex) => <div className="checklist-item" key={item.id}><div className="checklist-reorder"><button aria-label="Move question up" disabled={sectionIndex === 0 || saving || showEditor} onClick={() => moveQuestion(index, -1)}><ArrowUp size={14} /></button><button aria-label="Move question down" disabled={sectionIndex === entries.length - 1 || saving || showEditor} onClick={() => moveQuestion(index, 1)}><ArrowDown size={14} /></button></div><span className="checklist-order">{String(sectionIndex + 1).padStart(2, '0')}</span><div className="checklist-question"><strong>{item.text}</strong><small>{questionTypeLabel(item.type || 'TEXT')} · {section === 'IREMBO' ? 'Required' : 'Optional'}{item.options?.length ? ` · ${item.options.join(', ')}` : ''}</small></div><select className="input checklist-section-select" aria-label={`Section for ${item.text}`} value={item.section || section} disabled={saving || showEditor} onChange={(event) => changeQuestionSection(item.id, event.target.value)}><option value="IREMBO">Section A · IREMBO</option><option value="DDIN">Section B · DDIN</option></select><button className="delete-question" aria-label={`Edit ${item.text}`} title="Edit question" disabled={saving || showEditor || hasUnsavedListChanges} onClick={() => beginEditQuestion(item)}><Pencil size={15} /></button><button className="delete-question" aria-label={`Delete ${item.text}`} title="Delete question" disabled={saving || showEditor || hasUnsavedListChanges} onClick={() => setDeleteId(item.id)}><Trash2 size={15} /></button></div>)}</div> : <div className="detail-empty">No {section} questions are currently saved in the shared template.</div>}
        </div>;
      })}
      <div className="checklist-save-row"><span>{checklist.length} configured question{checklist.length === 1 ? '' : 's'}{hasUnsavedListChanges ? ' · unsaved order or section changes' : ' · shared across administrator portals'}</span><button className="btn btn-primary" onClick={saveChecklistOrder} disabled={saving || !hasUnsavedListChanges}><Save size={15} />{saving ? 'Saving…' : 'Save order and sections'}</button></div>
    </section>
    <ConfirmDialog open={Boolean(deleteId)} title="Delete this visit question?" message="This removes the question from the shared template and future visit report forms. Answers already submitted will remain in their visit records." confirmLabel="Delete question" loading={saving} onConfirm={deleteQuestion} onClose={() => { if (!saving) setDeleteId(null); }} />
  </div>;
}
