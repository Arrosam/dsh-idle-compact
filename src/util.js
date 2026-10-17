/** Small pure helpers shared by the Host modules. */

/** Read a volatile config reference (`.get()`) or a plain value; non-finite numbers fall back. */
export function live(value, fallback) {
  const v = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** Readable text for any thrown value. */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
