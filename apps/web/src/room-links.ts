type Mode = 'demo' | 'live';

let nativeLinks = false;

export function enableRoomLinks() {
  nativeLinks = true;
}

export function roomLink(mode: Mode, roomId: string) {
  const target = 'room/' + mode + '/' + roomId;
  return (nativeLinks ? 'agent-chat://' : location.origin + '/#') + target;
}

export function readRoomLink(hash: string) {
  const match = /^#room\/(live|demo)\/(room_[a-zA-Z0-9_-]{1,96})$/.exec(hash);
  return match ? { mode: match[1] as Mode, roomId: match[2] } : undefined;
}
