// Model IDs accepted by Antigravity 2.43.1. A bare family name is
// not a valid host model ID, even if effort is omitted in the UI.
const standard = ['low', 'medium', 'high'];
export const antigravityPresets = new Map<string, string[]>([
  ['gemini-4-neon', [...standard, 'xhigh']],
  ['gemini-4-hydrogen', [...standard, 'xhigh']],
  ['gemini-4-hydrogen-tiered', ['high', 'xhigh']],
  ['gemini-4-carbon', standard],
  ['gemini-helium', standard],
  ['gemini-helium-tiered', ['high']],
  ['gemini-3.5-flash-lite', []],
  ['gemini-3.8-flash-tiered', []],
  ['claude-opus-5-5', standard],
  ['claude-sonnet-5-5', standard],
]);
export function antigravityEffort(model: string, effort?: string) {
  const options = antigravityPresets.get(model);
  return effort || (options?.includes('medium') ? 'medium' : options?.[0]);
}
export function antigravityModelId(model: string, effort?: string) {
  const suffix = antigravityEffort(model, effort);
  return suffix ? model + '-' + suffix : model;
}
