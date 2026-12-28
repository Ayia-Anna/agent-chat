// Runs only in the opaque-origin sandbox. Receive text through a private port,
// and return a static SVG, never DOM nodes or Mermaid's interaction handlers.
const engine = window.mermaid;
engine.initialize({
  startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
  maxTextSize: 50000, maxEdges: 500, theme: 'base', htmlLabels: false,
  fontFamily: 'Segoe UI, Microsoft YaHei UI, sans-serif',
  themeVariables: {
    darkMode: true, background: '#191918', primaryColor: '#392a23',
    primaryTextColor: '#faf0e7', primaryBorderColor: '#ed885a',
    secondaryColor: '#263833', secondaryTextColor: '#e0f8f2', secondaryBorderColor: '#67bda9',
    tertiaryColor: '#292826', tertiaryTextColor: '#eee7dd', tertiaryBorderColor: '#68635a',
    clusterBkg: '#222221', clusterBorder: '#635c50', titleColor: '#f4f0e5',
    textColor: '#f4f0e5', lineColor: '#c3b8aa', edgeLabelBackground: '#292825',
    actorTextColor: '#f4f0e5', signalTextColor: '#f4f0e5', signalColor: '#c3b8aa',
    noteBkgColor: '#373123', noteTextColor: '#f4f0e5', noteBorderColor: '#ffbf48',
  },
  flowchart: {htmlLabels:false, useMaxWidth:false, curve:'basis', nodeSpacing:32, rankSpacing:48},
});
window.addEventListener('message', async event => {
  if (event.source !== parent || !event.ports[0] || typeof event.data !== 'string') return;
  const port = event.ports[0];
  try {
    const text = event.data;
    const flow = /^(?:flowchart|graph)\s/im.test(text);
    const {svg} = await engine.render('diagram', flow ? text.replace(/\\n/g, '<br/>') : text);
    // Give responsive SVGs an intrinsic size when used as stand-alone images.
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    if (root.localName !== 'svg') throw new Error('Invalid diagram');
    const box = root.viewBox.baseVal;
    if (box.width && box.height) {
      root.setAttribute('width', String(box.width));
      root.setAttribute('height', String(box.height));
      root.style.removeProperty('max-width');
    }
    port.postMessage(new XMLSerializer().serializeToString(root));
  } catch {
    port.postMessage(null);
  } finally { port.close(); }
});
