import { parseDrawnixDocument } from "@ttsworld/drawnix/editor";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const decodeObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const conflict = Symbol();
type Value = Schema.Json | undefined;

function isObject(value: Value): value is Schema.JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function elements(value: Value): Map<string, Schema.Json> | null {
  if (!Array.isArray(value)) return null;
  const result = new Map<string, Schema.Json>();
  for (const element of value as ReadonlyArray<Schema.Json>) {
    if (!isObject(element) || typeof element.id !== "string" || result.has(element.id)) return null;
    result.set(element.id, element);
  }
  return result;
}

function insertions(order: ReadonlyArray<string>, base: ReadonlySet<string>) {
  const byNextSibling = new Map<string | null, string[]>();
  let pending: string[] = [];
  for (const id of order) {
    if (base.has(id)) {
      byNextSibling.set(id, pending);
      pending = [];
    } else {
      pending.push(id);
    }
  }
  byNextSibling.set(null, pending);
  return byNextSibling;
}

function mergeOrder(
  base: ReadonlyArray<string>,
  local: ReadonlyArray<string>,
  disk: ReadonlyArray<string>,
) {
  if (Equal.equals(local, disk) || Equal.equals(base, disk)) return local;
  if (Equal.equals(base, local)) return disk;
  const existing = new Set(base);
  if (
    !Equal.equals(
      base,
      local.filter((id) => existing.has(id)),
    ) ||
    !Equal.equals(
      base,
      disk.filter((id) => existing.has(id)),
    )
  )
    return null;
  const diskIds = new Set(disk);
  if (local.some((id) => !existing.has(id) && diskIds.has(id))) return null;
  const localInserts = insertions(local, existing);
  const diskInserts = insertions(disk, existing);
  return [...base, null].flatMap((next) => [
    ...(diskInserts.get(next) ?? []),
    ...(localInserts.get(next) ?? []),
    ...(next === null ? [] : [next]),
  ]);
}

function mergeElements(
  base: Map<string, Schema.Json>,
  local: Map<string, Schema.Json>,
  disk: Map<string, Schema.Json>,
) {
  const merged = new Map<string, Schema.Json>();
  for (const id of new Set([...base.keys(), ...local.keys(), ...disk.keys()])) {
    const value = mergeValue(base.get(id), local.get(id), disk.get(id));
    if (value === conflict) return conflict;
    if (value !== undefined) merged.set(id, value);
  }
  const remaining = (version: Map<string, Schema.Json>) =>
    Array.from(version.keys()).filter((id) => merged.has(id));
  const order = mergeOrder(remaining(base), remaining(local), remaining(disk));
  return order ? order.flatMap((id) => merged.get(id) ?? []) : conflict;
}

function mergeValue(base: Value, local: Value, disk: Value, key?: string): Value | typeof conflict {
  if (Equal.equals(local, disk) || Equal.equals(base, disk)) return local;
  if (Equal.equals(base, local)) return disk;
  if (isObject(base) && isObject(local) && isObject(disk)) {
    const entries: Array<readonly [string, Schema.Json]> = [];
    const own = (value: Schema.JsonObject, field: string) =>
      Object.hasOwn(value, field) ? value[field] : undefined;
    for (const field of new Set([
      ...Object.keys(base),
      ...Object.keys(local),
      ...Object.keys(disk),
    ])) {
      const before = own(base, field);
      const edited = own(local, field);
      const saved = own(disk, field);
      // Keep the saved view if both editors navigated while making independent canvas edits.
      const value =
        key === undefined && field === "viewport" && !Equal.equals(before, saved)
          ? saved
          : mergeValue(before, edited, saved, field);
      if (value === conflict) return conflict;
      if (value !== undefined) entries.push([field, value]);
    }
    return Object.fromEntries(entries);
  }
  if (key === "elements" || key === "children") {
    const baseElements = elements(base);
    const localElements = elements(local);
    const diskElements = elements(disk);
    if (baseElements && localElements && diskElements)
      return mergeElements(baseElements, localElements, diskElements);
  }
  return conflict;
}

/** Merge independent element edits. Overlapping fields and ambiguous node moves keep both drafts. */
export function mergeDrawnix(base: string, local: string, disk: string): string | null {
  try {
    const merged = mergeValue(decodeObject(base), decodeObject(local), decodeObject(disk));
    if (merged === conflict || merged === undefined) return null;
    const contents = disk === base ? local : JSON.stringify(merged);
    const document = parseDrawnixDocument(contents);
    const ids = new Set<string>();
    const pending = [...document.elements];
    while (pending.length > 0) {
      const element = pending.pop()!;
      if (ids.has(element.id)) return null;
      ids.add(element.id);
      if (element.children) {
        for (const child of element.children) pending.push(child);
      }
    }
    return contents;
  } catch {
    return null;
  }
}
