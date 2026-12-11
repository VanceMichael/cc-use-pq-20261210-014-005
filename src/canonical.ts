import { createHash } from 'node:crypto';

/** 键排序的规范化 JSON，使同一决定在不同构造顺序下产生相同摘要。 */
export function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJSON).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJSON(record[key]))
    .join(',') + '}';
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function isSlug(value: unknown, label: string, max = 47): value is string {
  if (typeof value !== 'string' || !new RegExp('^[a-z][a-z0-9-]{0,' + max + '}$').test(value)) {
    throw new RangeError(label + '无法识别');
  }
  return true;
}

export function isDate(value: unknown, label: string): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError(label + '需要 YYYY-MM-DD 日期');
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new RangeError(label + '日期不存在');
  }
  return true;
}
