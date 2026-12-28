import { useState, useEffect, useRef } from 'react';
import type { Attachment } from '@agent-chat/shared';
import { fileBlob } from '../api';
import { Icon } from './Icon';
import { AttachmentViewer, attachmentKind, localBridge, openOriginal } from './AttachmentViewer';

export function encodeFile(file: File) {
  return new Promise<{ name: string; data: string }>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] });
    reader.onerror = () => reject(Error('无法读取 ' + file.name));
    reader.readAsDataURL(file);
  });
}

// Rebuild a geometry-only SVG. Never mount model XML or follow embedded URLs.
async function geometryPreview(blob: Blob) {
  const xml = await blob.text();
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error();
  const ns = 'http://www.w3.org/2000/svg';
  const doc = new DOMParser().parseFromString(xml, 'image/svg+xml');
  if (doc.documentElement.localName !== 'svg' || doc.getElementsByTagName('*').length > 1500) throw Error();
  function copy(el: Element, depth: number): Element {
    if (
      depth > 20 ||
      el.namespaceURI !== ns ||
      !/^(svg|g|rect|circle|ellipse|path|line|polygon|polyline)$/.test(el.localName)
    )
      throw Error();
    const fresh = document.createElementNS(ns, el.localName);
    for (const attr of Array.from(el.attributes)) {
      if (attr.name === 'xmlns') continue;
      if (
        !/^(viewBox|width|height|fill|fill-rule|stroke|stroke-width|stroke-linejoin|stroke-linecap|opacity|x|y|x1|y1|x2|y2|r|rx|ry|cx|cy|points|d|transform)$/.test(
          attr.name,
        ) ||
        !/^[a-zA-Z0-9., #()+\s-]+$/.test(attr.value) ||
        /url/i.test(attr.value)
      )
        throw Error();
      fresh.setAttribute(attr.name, attr.value);
    }
    for (const child of Array.from(el.children)) fresh.append(copy(child, depth + 1));
    return fresh;
  }
  const root = copy(doc.documentElement, 0);
  return new Blob([new XMLSerializer().serializeToString(root)], { type: 'image/svg+xml' });
}

export function Media({ file }: { file: Attachment }) {
  // Share only an in-flight fetch, never retain a global cache of attachment bodies.
  const pending = useRef<Promise<Blob> | null>(null);
  function load() {
    return (pending.current ??= fileBlob(file.id).finally(() => {
      pending.current = null;
    }));
  }
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  const [copied, setCopied] = useState('');
  async function copyPath() {
    if (!file.path) return;
    try {
      await navigator.clipboard.writeText(file.path);
      setCopied('已复制');
    } catch {
      setCopied('无法复制');
    }
  }
  const ref = useRef<HTMLDivElement>(null);
  const [viewing,view]=useState(false);
  const kind=attachmentKind(file);
  const svg = file.size <= 512 * 1024 && file.name.toLowerCase().endsWith('.svg');
  const image = kind==='image', video = kind==='video';
  const isSvg=file.name.toLowerCase().endsWith('.svg') || file.mime==='image/svg+xml';
  async function preview(){
    const blob=await load();
    if (isSvg && !svg) throw Error();
    return svg ? geometryPreview(blob) : blob;
  }
  useEffect(() => {
    if (!image && !video) return;
    let alive = true,
      src = '';
    const watcher = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      watcher.disconnect();
      preview()
        .then((blob) => {
          if (alive) setUrl((src = URL.createObjectURL(blob)));
        })
        .catch(() => setError(true));
    });
    watcher.observe(ref.current!);
    return () => {
      alive = false;
      watcher.disconnect();
      if (src) URL.revokeObjectURL(src);
    };
  }, [file.id, image, video, svg]);
  function open(){
    if ((kind==='local'||error)&&localBridge()) openOriginal(file);
    else view(true);
  }
  return (
    <div className="media-item" ref={ref}>
      {(video || image) && !error && (
        <div className="preview">
          {url &&
            (image ? (
              <button onClick={open}>
                <img src={url} alt={file.name} onError={() => setError(true)} />
              </button>
            ) : (
              <video src={url} controls controlsList="nodownload" preload="metadata" onError={() => setError(true)} />
            ))}
        </div>
      )}
      <button className="media-open" onClick={open} title={(kind==='local'?'本地查看':'预览')+' · '+(file.path||file.name)}>
        <Icon name={kind==='local'?'folder':kind==='audio'||video?'play':'document'} size={15} />
        <span>{file.name}</span>
        <small>{Math.ceil(file.size / 1024)} KB</small>
      </button>
      {file.path && (
        <button className="media-copy" title={file.path} onClick={copyPath} onBlur={() => setCopied('')}>
          {copied || '复制路径'}
        </button>
      )}
      {error && <small>无法预览，请在本地查看或检查原文件是否已移动或删除</small>}
      {viewing && <AttachmentViewer file={file} kind={kind} load={preview} close={()=>view(false)}/>}
    </div>
  );
}
