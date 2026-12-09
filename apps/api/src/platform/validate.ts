import { badRequest } from './errors.ts';

/** A tiny schema validator: every API input is checked on the server, never trusted from the UI. */
export type Validator<T> = (value: unknown, path: string) => T;
export type Infer<V> = V extends Validator<infer T> ? T : never;

function fail(path: string, message: string): never {
  throw badRequest(`${path} ${message}`, { field: path });
}

export const v = {
  string(opts: { min?: number; max?: number; pattern?: RegExp; trim?: boolean } = {}): Validator<string> {
    const { min = 1, max = 500, pattern, trim = true } = opts;
    return (value, path) => {
      if (typeof value !== 'string') fail(path, 'must be a string');
      const text = trim ? value.trim() : value;
      if (text.length < min) fail(path, min === 1 ? 'is required' : `must be at least ${min} characters`);
      if (text.length > max) fail(path, `must be at most ${max} characters`);
      if (pattern && !pattern.test(text)) fail(path, 'has an invalid format');
      return text;
    };
  },
  email(): Validator<string> {
    return (value, path) => {
      const text = v.string({ max: 254 })(value, path).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) fail(path, 'must be an email address');
      return text;
    };
  },
  code(): Validator<string> {
    return v.string({ min: 2, max: 40, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]*$/ });
  },
  int(opts: { min?: number; max?: number } = {}): Validator<number> {
    const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = opts;
    return (value, path) => {
      const num = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof num !== 'number' || !Number.isInteger(num)) fail(path, 'must be a whole number');
      if (num < min) fail(path, `must be at least ${min}`);
      if (num > max) fail(path, `must be at most ${max}`);
      return num;
    };
  },
  bool(): Validator<boolean> {
    return (value, path) => {
      if (typeof value !== 'boolean') fail(path, 'must be true or false');
      return value;
    };
  },
  isoDate(): Validator<string> {
    return (value, path) => {
      const text = v.string({ max: 40 })(value, path);
      const time = Date.parse(text);
      if (Number.isNaN(time)) fail(path, 'must be an ISO-8601 date');
      return new Date(time).toISOString();
    };
  },
  oneOf<const T extends readonly string[]>(values: T): Validator<T[number]> {
    return (value, path) => {
      if (typeof value !== 'string' || !values.includes(value))
        fail(path, `must be one of: ${values.join(', ')}`);
      return value as T[number];
    };
  },
  optional<T>(inner: Validator<T>): Validator<T | undefined> {
    return (value, path) =>
      value === undefined || value === null || value === '' ? undefined : inner(value, path);
  },
  array<T>(inner: Validator<T>, opts: { min?: number; max?: number } = {}): Validator<T[]> {
    const { min = 0, max = 500 } = opts;
    return (value, path) => {
      if (!Array.isArray(value)) fail(path, 'must be a list');
      if (value.length < min) fail(path, `must have at least ${min} item(s)`);
      if (value.length > max) fail(path, `must have at most ${max} items`);
      return value.map((item, index) => inner(item, `${path}[${index}]`));
    };
  },
  object<S extends Record<string, Validator<unknown>>>(shape: S): Validator<{ [K in keyof S]: Infer<S[K]> }> {
    return (value, path) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        fail(path, 'must be an object');
      const input = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [key, validator] of Object.entries(shape)) {
        out[key] = validator(input[key], path ? `${path}.${key}` : key);
      }
      return out as { [K in keyof S]: Infer<S[K]> };
    };
  },
  record(): Validator<Record<string, unknown>> {
    return (value, path) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value))
        fail(path, 'must be an object');
      return value as Record<string, unknown>;
    };
  },
};

export function parse<T>(validator: Validator<T>, value: unknown): T {
  return validator(value, '');
}
