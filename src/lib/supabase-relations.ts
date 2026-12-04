export function relatedRecord<T extends object>(relation: unknown): T | null {
  const value = Array.isArray(relation) ? relation[0] : relation;
  return value && typeof value === "object" ? (value as T) : null;
}

export function relatedName(relation: unknown) {
  const value = relatedRecord<{ name?: unknown }>(relation);
  return typeof value?.name === "string" ? value.name : null;
}
