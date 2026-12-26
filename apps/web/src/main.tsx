import React from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';

const root = createRoot(document.getElementById('root')!);
async function start() {
  try {
    const health = await fetch('/v1/health', { cache: 'no-store' }).then((res) => res.json());
    if (!health.ok) throw Error('Service unavailable');
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    );
  } catch {
    root.render(<button onClick={() => void start()}>服务暂时不可用，重新连接</button>);
  }
}
void start();
