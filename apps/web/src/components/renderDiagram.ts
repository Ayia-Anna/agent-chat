/// <reference types="vite/client" />
import mermaidUrl from 'mermaid/dist/mermaid.min.js?url';
import renderer from './diagram-frame.js?raw';

let frame: HTMLIFrameElement | undefined;
let queue = Promise.resolve();

function createFrame() {
  const el = document.createElement('iframe');
  el.setAttribute('sandbox', 'allow-scripts');
  el.setAttribute('aria-hidden','true');
  el.tabIndex = -1;
  // Mermaid needs real text measurements, so display:none does not work.
  el.style.cssText = 'position:fixed;left:-10000px;top:0;width:1280px;height:720px;visibility:hidden;pointer-events:none;border:0';
  const nonce = crypto.randomUUID();
  el.srcdoc = `<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <body><script nonce="${nonce}" src="${mermaidUrl}"></script>
    <script nonce="${nonce}">${renderer}</script>`;
  return el;
}

// Serialize graphs in one renderer. Cancel obsolete drafts before they reach it.
export function renderDiagram(source:string, signal:AbortSignal):Promise<string|null> {
  const job = queue.then(()=>new Promise<string|null>(resolve=>{
    if (signal.aborted || source.length>50000) return resolve(null);
    const channel = new MessageChannel();
    const timeout = window.setTimeout(()=>{
      frame?.remove();
      frame=undefined;
      finish(null);
    },12000);
    function finish(svg:string|null) {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(svg);
    }
    channel.port1.onmessage = ({data})=>finish(typeof data==='string' ? data : null);
    const send=()=>frame?.contentWindow?.postMessage(source,'*',[channel.port2]);
    if (!frame) {
      frame=createFrame();
      frame.addEventListener('load',send,{once:true});
      document.body.append(frame);
    } else send();
  }));
  queue = job.then(()=>{},()=>{});
  return job;
}
