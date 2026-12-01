// Type guards for arguments of net events. Everything a client sends is `unknown` until checked here.

export type Check<T> = (value: unknown) => value is T;

export function int(min: number, max: number): Check<number> {
  return (value): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function str(minLength: number, maxLength: number): Check<string> {
  return (value): value is string =>
    typeof value === 'string' && value.length >= minLength && value.length <= maxLength;
}

export function custom<T>(test: (value: unknown) => boolean): Check<T> {
  return (value): value is T => test(value);
}

export type Checks<T extends unknown[]> = { [K in keyof T]: Check<T[K]> };

// Exact length: extra arguments are as suspicious as missing ones.
export function checkArgs<T extends unknown[]>(args: unknown[], checks: Checks<T>): args is T {
  return args.length === checks.length && checks.every((check, i) => check(args[i]));
}

const MAX_METADATA_JSON = 512;

// Metadata is stored as JSON text: flat object of primitives, bounded size, no surprises.
export function isMetadata(value: unknown): value is Record<string, string | number | boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > 16) return false;
  const flat = entries.every(
    ([key, v]) =>
      key.length > 0 &&
      key.length <= 32 &&
      (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))),
  );
  return flat && JSON.stringify(value).length <= MAX_METADATA_JSON;
}
