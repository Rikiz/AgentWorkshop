import { useId, useRef, useState } from "react";
import { ChevronUp, Folder, FolderOpen } from "lucide-react";
import { api } from "./api.ts";

type Listing = { cwd: string; parent?: string; directories: { name: string; path: string }[] };

export function DirectoryField({ initial, error }: { initial: string; error?: string }) {
  const errorId = useId();
  const [value, setValue] = useState(initial);
  const [listing, setListing] = useState<Listing>();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [valid, setValid] = useState(false);
  const latest = useRef(0);

  async function browse(cwd?: string) {
    const request = ++latest.current;
    setVisible(true);
    setBusy(true);
    setFeedback("");
    try {
      const next = await api<Listing>("/workspaces/browse", { cwd: cwd || undefined });
      if (request === latest.current) setListing(next);
    } catch (error) {
      if (request === latest.current) {
        setListing(undefined);
        setValid(false);
        setFeedback(error instanceof Error ? error.message : "无法读取目录。");
      }
    } finally { if (request === latest.current) setBusy(false); }
  }

  async function validate() {
    const request = ++latest.current;
    setBusy(true);
    try {
      const checked = await api<{ cwd: string }>("/workspaces/validate", { cwd: value });
      if (request === latest.current) {
        setValue(checked.cwd); setValid(true); setFeedback("工作目录可用。");
      }
    } catch (error) {
      if (request === latest.current) {
        setValid(false); setFeedback(error instanceof Error ? error.message : "无法验证目录。");
      }
    } finally { if (request === latest.current) setBusy(false); }
  }

  function hide() { latest.current++; setVisible(false); setBusy(false); setListing(undefined); }

  return <div className="directory-field">
    <label>工作目录
      <input name="cwd" required value={value} aria-invalid={!!error} aria-describedby={error ? errorId : undefined} placeholder="输入本机文件夹的绝对路径" onChange={event => {
        hide(); setValue(event.target.value); setFeedback(""); setValid(false);
      }} />
    </label>
    {error && <small id={errorId} role="alert" className="directory-error">{error}</small>}
    <div className="directory-actions">
      <button type="button" disabled={busy} onClick={() => void browse(value)}><FolderOpen size={15}/> 浏览文件夹</button>
      <button type="button" disabled={busy || !value} onClick={() => void validate()}>验证路径</button>
    </div>
    {feedback && <small role="status" className={valid ? "directory-valid" : "directory-error"}>{feedback}</small>}
    {visible && <section className="directory-browser" aria-label="选择本机文件夹">
      <header><strong>选择本机文件夹</strong><button type="button" onClick={hide}>关闭</button></header>
      {listing && <>
        <div className="directory-location">{listing.cwd}</div>
        {listing.parent && <button type="button" disabled={busy} onClick={() => void browse(listing.parent)}><ChevronUp size={15}/> 上一级</button>}
        <ul>{listing.directories.map(folder => <li key={folder.path}><button type="button" disabled={busy} onClick={() => void browse(folder.path)}><Folder size={15}/>{folder.name}</button></li>)}</ul>
        {!listing.directories.length && <small>此处没有可选的子文件夹。</small>}
        <button type="button" className="primary" disabled={busy} onClick={() => {
          setValue(listing.cwd); setValid(true); setFeedback("工作目录可用。"); hide();
        }}>使用此文件夹</button>
      </>}
      {!listing && !busy && <button type="button" onClick={() => void browse()}>从用户主目录浏览</button>}
      {busy && <small role="status">正在读取文件夹…</small>}
    </section>}
  </div>;
}
