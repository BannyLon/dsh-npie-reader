/**
 * 电子书**术语表**面板（0.96.0）。
 *
 * 为什么是一个独立弹层而不是塞进读法菜单：读法菜单是「怎么读这本书」的三选一
 * + 导出，属于**即时切换**；术语表要编辑几十行、要逐条对照原文，塞进那个小
 * 菜单里会把它撑成一张表单。弹层复用 `dialogs.jsx` 的 `Modal`（Esc 关闭、
 * 点背景关闭都已经处理过，不需要再写一套）。
 *
 * 三条判据（改动前先读）：
 * 1. **生成与重译都要二次确认**：前者花 1 次模型调用且会替换现有术语，
 *    后者每节 1 次调用。第一下只把按钮文案改成「再点一次确认」，第二下才发请求。
 * 2. **计划只读、重译才写**：打开面板 / 保存后自动拉一次 `plan`（只读），
 *    把「几节可能仍用旧译名、约多少字」报给用户；只有他点了重译才会真正入队。
 * 3. **保存前不静默丢编辑**：保存成功才用服务端规范化后的术语替换本地行；
 *    失败时保留本地行并显示错误，用户不必重新敲一遍。
 */
import { useCallback, useEffect, useState } from 'react';
import { Modal } from './dialogs.jsx';
import {
  fetchEbookGlossary, fetchEbookGlossaryPlan, generateEbookGlossary,
  postEbookGlossaryRetranslate, saveEbookGlossary,
} from './library-api.js';

function rowFromTerm(term) {
  return {
    source: String(term?.source ?? ''),
    target: String(term?.target ?? ''),
    aliases: Array.isArray(term?.aliases) ? term.aliases.join(', ') : '',
    category: String(term?.category ?? 'term'),
    frequency: Number(term?.frequency) || 0,
    notes: String(term?.notes ?? ''),
  };
}

function termFromRow(row) {
  return {
    source: String(row.source ?? '').trim(),
    target: String(row.target ?? '').trim(),
    aliases: String(row.aliases ?? '')
      .split(/[,，;；\n]/)
      .map((item) => item.trim())
      .filter((item) => item !== ''),
    category: row.category ?? 'term',
    frequency: Number(row.frequency) || 0,
    notes: row.notes ?? '',
  };
}

const EMPTY_ROW = { source: '', target: '', aliases: '', category: 'term', frequency: 0, notes: '' };

export function BookGlossary({ book, notify = () => {}, onStarted, onClose }) {
  const [status, setStatus] = useState('loading');
  const [rows, setRows] = useState([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [plan, setPlan] = useState(null);
  const [confirmGenerate, setConfirmGenerate] = useState(false);
  const [confirmRetranslate, setConfirmRetranslate] = useState(false);

  const applyTerms = useCallback((terms) => {
    setRows((Array.isArray(terms) ? terms : []).map(rowFromTerm));
    setDirty(false);
  }, []);

  const refreshPlan = useCallback(async () => {
    try {
      const body = await fetchEbookGlossaryPlan(book.id);
      setPlan(body && typeof body === 'object' ? body : null);
      setConfirmRetranslate(false);
    } catch {
      setPlan(null);
    }
  }, [book.id]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const body = await fetchEbookGlossary(book.id);
        if (!alive) return;
        applyTerms(body.terms ?? []);
        setStatus('ready');
        void refreshPlan();
      } catch (cause) {
        if (!alive) return;
        setStatus('error');
        setError(String(cause?.message ?? cause));
      }
    })();
    return () => { alive = false; };
  }, [book.id, applyTerms, refreshPlan]);

  const updateRow = (index, field, value) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)));
    setDirty(true);
    setConfirmGenerate(false);
  };

  const addRow = () => {
    setRows((prev) => [...prev, { ...EMPTY_ROW }]);
    setDirty(true);
  };

  const removeRow = (index) => {
    setRows((prev) => prev.filter((_, i) => i !== index));
    setDirty(true);
    setConfirmGenerate(false);
  };

  const onSave = async () => {
    if (busy !== '') return;
    setBusy('saving');
    setError('');
    try {
      const body = await saveEbookGlossary(book.id, rows.map(termFromRow));
      applyTerms(body.terms ?? []);
      notify(`术语表已保存（${(body.terms ?? []).length} 条）`);
      await refreshPlan();
    } catch (cause) {
      setError(String(cause?.message ?? cause));
    } finally {
      setBusy('');
    }
  };

  const onGenerate = async () => {
    if (busy !== '') return;
    if (!confirmGenerate && (rows.length > 0 || dirty)) {
      setConfirmGenerate(true);
      return;
    }
    setBusy('generating');
    setError('');
    try {
      const body = await generateEbookGlossary(book.id);
      applyTerms(body.terms ?? []);
      setConfirmGenerate(false);
      notify(`已提取 ${(body.terms ?? []).length} 条术语（采样 ${Array.isArray(body.sampled) ? body.sampled.length : 0} 节）`);
      await refreshPlan();
    } catch (cause) {
      setError(String(cause?.message ?? cause));
    } finally {
      setBusy('');
    }
  };

  const onRetranslate = async () => {
    if (busy !== '' || plan === null || !(plan.count > 0)) return;
    if (!confirmRetranslate) {
      setConfirmRetranslate(true);
      return;
    }
    setBusy('retranslating');
    setError('');
    try {
      const sections = (Array.isArray(plan.sections) ? plan.sections : []).map((item) => item.n);
      const body = await postEbookGlossaryRetranslate(book.id, sections);
      setConfirmRetranslate(false);
      notify(`已开始重译 ${sections.length} 节，进度看左栏「澄境阅读助手」`);
      onStarted?.(body);
      onClose?.();
    } catch (cause) {
      setError(String(cause?.message ?? cause));
    } finally {
      setBusy('');
    }
  };

  const locked = busy !== '';

  return (
    <Modal label={`术语表 · ${book?.title ?? ''}`} onClose={onClose} wide>
      <div className="npr-gloss">
        <header className="npr-gloss-head">
          <div className="npr-gloss-heading">
            <h3>术语表 · {book?.title ?? ''}</h3>
            <p>统一人名、地名与专有名词的译名。翻译每一节时会自动带上本节命中的术语。</p>
          </div>
          <button type="button" className="npr-gloss-close" onClick={onClose}>关闭</button>
        </header>

        {status === 'loading' && <p className="npr-gloss-note">正在读取术语表…</p>}
        {error !== '' && <p className="npr-gloss-error" role="alert">{error}</p>}

        {status === 'ready' && (
          <>
            <div className="npr-gloss-list">
              {rows.length === 0 ? (
                <p className="npr-gloss-note">还没有术语。可以手工添加，或者从原文提取（1 次模型调用）。</p>
              ) : rows.map((row, index) => (
                <div className="npr-gloss-row" key={index}>
                  <input
                    className="npr-gloss-input"
                    value={row.source}
                    placeholder="原文（如 Hermione Granger）"
                    aria-label={`第 ${index + 1} 条原文`}
                    disabled={locked}
                    onChange={(event) => updateRow(index, 'source', event.target.value)}
                  />
                  <span className="npr-gloss-arrow" aria-hidden="true">→</span>
                  <input
                    className="npr-gloss-input"
                    value={row.target}
                    placeholder="统一译名（如 赫敏·格兰杰）"
                    aria-label={`第 ${index + 1} 条译名`}
                    disabled={locked}
                    onChange={(event) => updateRow(index, 'target', event.target.value)}
                  />
                  <input
                    className="npr-gloss-input is-alias"
                    value={row.aliases}
                    placeholder="别名（逗号分隔，可空）"
                    aria-label={`第 ${index + 1} 条别名`}
                    disabled={locked}
                    onChange={(event) => updateRow(index, 'aliases', event.target.value)}
                  />
                  <button
                    type="button"
                    className="npr-gloss-del"
                    title="删除这一条"
                    aria-label={`删除第 ${index + 1} 条`}
                    disabled={locked}
                    onClick={() => removeRow(index)}
                  >×</button>
                </div>
              ))}
            </div>

            <div className="npr-gloss-actions">
              <button type="button" className="npr-gloss-btn" disabled={locked} onClick={addRow}>
                ＋ 添加一行
              </button>
              <button type="button" className="npr-gloss-btn" disabled={locked} onClick={onGenerate}>
                {busy === 'generating'
                  ? '正在提取术语…'
                  : confirmGenerate
                    ? '再点一次：替换现有术语（1 次模型调用）'
                    : '从原文提取术语（1 次模型调用）'}
              </button>
              <button type="button" className="npr-gloss-btn is-primary" disabled={locked || !dirty} onClick={onSave}>
                {busy === 'saving' ? '保存中…' : '保存'}
              </button>
            </div>

            {plan !== null && plan.count > 0 && (
              <div className="npr-gloss-plan" role="status">
                <p>
                  按已保存的术语表检查：<strong>{plan.count}</strong> 节已译内容可能仍用旧译名
                  （约 {Number(plan.chars || 0).toLocaleString('zh-CN')} 字）。
                </p>
                <button
                  type="button"
                  className="npr-gloss-btn is-primary"
                  disabled={locked}
                  onClick={onRetranslate}
                >
                  {busy === 'retranslating'
                    ? '正在入队…'
                    : confirmRetranslate
                      ? `确认重译 ${plan.count} 节（会调用模型）`
                      : `重译这 ${plan.count} 节`}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
