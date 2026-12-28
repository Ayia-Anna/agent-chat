const paths = {
  copy:'M7 6V4a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2M4 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z',
  more:'M2 8.5h3v3H2zM8.5 8.5h3v3h-3zM15 8.5h3v3h-3z',
  pin:'M6 2h8l-1 6 3 3v1H4v-1l3-3zM10 12v6',
  rename:'M3 13 14 2l4 4L7 17l-5 1zM11 5l4 4',
  trash:'M2 5h16M7 5V2h6v3M5 5l1 13h8l1-13M8 8v7M12 8v7',
  close:'M4 4l12 12M16 4 4 16',
  globe:'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0M2 10h16M10 2Q3 10 10 18Q17 10 10 2',
  lock:'M4 9h12v9H4zM6 9V6a4 4 0 0 1 8 0v3M10 12v3',
  back:'M18 10H3m6-6-6 6 6 6',
  swap:'M2 6h15l-3-3M18 14H3l3 3',
  sessions:'M12 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0M2 17v-1c0-5 13-5 13 0v1M14 4a3 3 0 0 1 0 6m2 3q2 1 2 4',
  approvals:'M10 2 3 5v5q0 5 7 8 7-3 7-8V5zM6.5 10l2.5 2.5 4.5-5',
  settings:'M2 6h4m4 0h8M6 4h4v4H6zM2 14h9m4 0h3m-7-2h4v4h-4z',

  plus: 'M4 10h12M10 4v12',
  down: 'm5 8 5 5 5-5',
  right: 'm8 5 5 5-5 5',
  folder: 'M2 5V4h6l2 2h8v10H2ZM2 8h16',
  pause: 'M5 3h3v14H5zM12 3h3v14h-3z',
  stop: 'M3 3h14v14H3z',
  play: 'M5 2l12 8-12 8z',
  send: 'M3 3l15 7-15 7 3-7zM6 10h12',
  clip: 'M13 6l-7 7a2 2 0 0 0 3 3l8-8a4 4 0 0 0-6-6L3 10a5 5 0 0 0 7 7l6-6',
  document:'M4 2h8l4 4v12H4zM12 2v5h4M7 10h6M7 13h5',
  crown: 'M4 14 2 5l5 4 3-6 3 6 5-4-2 9zM4 17h12',
  at: 'M13 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0M13 7v4a2.5 2.5 0 0 0 5 0v-1a8 8 0 1 0-4 7',
};

export function Icon({name,size=16}:{name:keyof typeof paths;size?:number}){
  const solid=name==='pause'||name==='stop'||name==='play'||name==='more';
  return <svg className="ui-icon" aria-hidden="true" focusable="false" width={size} height={size}
    viewBox="0 0 20 20" fill={solid?'currentColor':'none'} stroke={solid?'none':'currentColor'}
    strokeWidth={name==='plus'?2:1.6} strokeLinejoin="round">
    <path d={paths[name]}/>
  </svg>
}
