/**
 * 设置页的「存储」卡（2026-10-25）。
 *
 * ── 为什么需要这张卡 ────────────────────────────────────────────────────
 *
 * 在这之前，插件在磁盘上攒东西的过程对用户是**完全不可见**的：解读缓存、
 * 网盘块缓存、`data.json.bak-*` 备份，三类加起来几十到几百 MB，界面上一个数字都没有。
 * 后果不是「不好看」，而是：
 *
 *   1. 用户不知道「清理」这件事存在，只能等磁盘满了才发现；
 *   2. 磁盘满的那一刻，界面上冒出的是 `ENOSPC: no space left on device` ——
 *      他既不知道是**这个插件**占的，也不知道该删什么。
 *
 * ⇒ 上限必须**看得见**（已用 / 上限），清理必须**点得到**，而且要说清楚
 *   「点这个按钮不会删掉我花钱生成的解读」—— 否则没人敢点。
 *
 * ── 四类缓存的区别（也是这张卡为什么分行显示）─────────────────────────
 *
 * | 类别 | 能不能重算 | 谁在管 |
 * | --- | --- | --- |
 * | 解读缓存 | 抽出的正文能重算，**解读不能**（要再调一次模型） | 512 MB 上限，超了自动清正文 |
 * | 网盘块缓存 | 能（重新下载） | 自己 1 GB 上限 + 整本淘汰，通常不用管 |
 * | 备份文件 | 就是垃圾 | 只留最近几份 |
 * | 语音识别 | 引擎 / 模型可重下（几十到几百 MB） | 不自动删模型，只清旧版本引擎与超期临时文件 |
 *
 * ★ 2026-12-31 重构：原来把四类塞进两行灰字（「网盘块缓存 · 备份文件 · 语音识别」），
 *   用户截图问「『语音识别』存储行在哪？我没看到」—— 数字在，但**看不出是一项**。
 *   现在每一项独立一行：左标签、右数值（等宽数字）、下附说明，顶上用一条占比条把
 *   「谁占了多少」画出来（语音识别 710 MB 占大头这件事一眼可见）。
 * ★ 清理按钮**不再是实心主色**：它是维护动作，不是这页的主线；实心粉块会和上面的
 *   「生成全部」抢视线（用户反馈「两个一样重的块」。实心只留给配书流程里的主动作）。
 * ★ 清理按钮只清「可重算的」那两类（正文 / OCR / 备份）。已生成的解读一个都不删：
 *   用户点的是「清理缓存」，不是「删掉我花过钱的解读」。要删解读得走「重新解读」，
 *   那里的文案会明确说会重新生成。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { cleanCache, fetchCacheUsage } from './library-api.js';

export function CacheSettings({ notify = () => {} }) {
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  /**
   * ★ `busy` 挡不住**同一帧内的第二次点击**：`setBusy(true)` 要到下一帧才刷新闭包，
   *   两次点击在同一帧里都能读到 `false` ⇒ 会并发起两次清理（第二次在删的同时
   *   扫目录，数字会自相矛盾）。ref 是同步的，用它当闸门。
   *   （同 `BookReader` 的 `ocrBusyRef`，那条注释里记的是同一个坑。）
   */
  const busyRef = useRef(false);

  const load = useCallback(async () => {
    try {
      setUsage(await fetchCacheUsage());
      setError('');
    } catch (reason) {
      setError(String(reason?.message ?? reason));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const clean = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNote('');
    try {
      const result = await cleanCache();
      if (result?.usage !== undefined && result.usage !== null) setUsage(result.usage);
      else await load();
      const freed = Number(result?.freed) || 0;
      const text = freed > 0
        ? `已清理，腾出 ${result.freedText ?? ''}`.trim()
        : '没有可清理的东西了（已生成的解读不参与清理）';
      setNote(text);
      notify(text);
      setError('');
    } catch (reason) {
      setError(String(reason?.message ?? reason));
    } finally {
      // 三件套的最后一件：无论成功失败都要复位，否则按钮会永久停在「正在清理…」。
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (usage === null) {
    return (
      <div className="npr-settings-card npr-store">
        <div className="npr-store-head"><h3>存储</h3></div>
        {error === ''
          ? <p className="npr-src-hint" role="status">正在统计缓存占用…</p>
          : <p className="npr-src-hint is-bad" role="alert">{error}</p>}
      </div>
    );
  }

  const over = usage.over === true;
  /** 四类占用，顺序即界面顺序（也是占比条从左到右的顺序）。每项都有 `bytes` 与 `text`。 */
  const rows = [
    {
      key: 'digests', label: '解读缓存',
      bytes: Number(usage.digests?.bytes) || 0, text: usage.digests?.text ?? '0 B',
      note: `上限 ${usage.limitText ?? ''}${Number(usage.digests?.books) > 0 ? ` · ${usage.digests.books} 本` : ''}`,
    },
    { key: 'pan', label: '网盘块缓存', bytes: Number(usage.panCache?.bytes) || 0, text: usage.panCache?.text ?? '0 B', note: '可重新下载' },
    {
      key: 'backups', label: '备份文件',
      bytes: Number(usage.backups?.bytes) || 0, text: usage.backups?.text ?? '0 B',
      note: Number(usage.backups?.count) > 0 ? `${usage.backups.count} 个` : '',
    },
    { key: 'asr', label: '语音识别', bytes: Number(usage.asr?.bytes) || 0, text: usage.asr?.text ?? '0 B', note: '引擎与模型' },
  ];
  const totalBytes = Number(usage.total) || rows.reduce((sum, row) => sum + row.bytes, 0);

  return (
    <div className="npr-settings-card npr-store">
      <div className="npr-store-head">
        <h3>存储</h3>
        <span className="npr-store-total">合计 <strong>{usage.totalText ?? '0 B'}</strong></span>
      </div>

      {/* 占比条：不用文字标签，靠下面每行同色圆点当图例。四个字节都为 0 时不画（空槽会被读成「有东西」）。 */}
      {totalBytes > 0 && (
        <div className="npr-store-bar" aria-hidden="true">
          {rows.filter((row) => row.bytes > 0).map((row) => (
            <span key={row.key} className={`npr-store-seg is-${row.key}`}
              style={{ width: `${(row.bytes / totalBytes) * 100}%` }} />
          ))}
        </div>
      )}

      <ul className="npr-store-rows">
        {rows.map((row) => (
          <li key={row.key} className="npr-store-row">
            <span className={`npr-store-dot is-${row.key}`} aria-hidden="true" />
            <span className="npr-store-label">{row.label}</span>
            {row.note !== '' && <span className="npr-store-note">{row.note}</span>}
            <strong className="npr-store-value">{row.text}</strong>
          </li>
        ))}
      </ul>

      {over && (
        <p className="npr-src-hint is-bad" role="status">
          解读缓存已经超过上限：自动清理腾不出更多空间了（剩下的都是已生成的解读，不会自动删）。
        </p>
      )}
      {error !== '' && <p className="npr-src-hint is-bad" role="alert">{error}</p>}
      {note !== '' && <p className="npr-src-hint" role="status">{note}</p>}

      <div className="npr-store-actions">
        <button type="button" className="npr-src-btn" disabled={busy} onClick={() => void clean()}>
          {busy ? '正在清理…' : '清理可重算的缓存'}
        </button>
        <p className="npr-src-hint">
          只删能从书上重新算出来的内容（抽出的正文、扫描页识别结果、备份文件）；已生成的解读不动。
          解读缓存超出上限时会自动清掉最早那几本书抽出的正文。
        </p>
      </div>
    </div>
  );
}
