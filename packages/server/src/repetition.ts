// Formatting differences only. Do not infer semantic equivalence.
function normalized(text: string) {
  return text
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[，。！？；：]/gu, (ch) =>
      ch === '。' ? '.' : String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
    );
}

export function repeatsAnswer(a: string, b: string) {
  if (a.trim() === b.trim()) return true;
  if (/[`<>{}]/u.test(a + b)) return false;
  return normalized(a) === normalized(b);
}
