export const MAX_FILES = 6;
export const MAX_BYTES = 16 * 1024 * 1024;
export function validAttachmentName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.trim().length > 0 &&
    name.length <= 180 &&
    !/[\\/\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(name)
  );
}
