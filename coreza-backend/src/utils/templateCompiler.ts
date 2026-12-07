import { isNodeResult } from "../contracts/nodeResult";
/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import { compileEditTemplate } from "../nodes/logic/editTemplate";
import { TYPED_EXPRESSION_FEATURES } from "../nodes/logic/safeExpression";
import { WorkflowNode } from "../nodes/types";
import { isTypedEditFieldRow } from "../nodes/logic/typedEditFieldRow";
import { pickJsonSource, resolveNodeAlias } from "./referenceResolution";
import { isFixedField, parameterEntries } from "./fieldValueModes";
import { compileComputedSliceReference } from "./computedSliceReferences";

/**
 * Template Pre-Compilation
 * ========================
 * Parses {{ $json.x.y }} and {{ $('Node').json.x.y }} templates at workflow
 * load time into direct accessor functions, eliminating per-bar regex parsing,
 * path splitting, and pickJsonSource probing.
 */

// Matches the same patterns as resolveReferences but used once at compile time
const TEMPLATE_REGEX = /\{\{\s*(?:(?:\$\(\s*(?:'([^']+)'|"([^"]+)")\s*\)\s*\.json)|(?:\$node\[\s*(?:"([^"]+)"|'([^']+)')\s*\]\s*\.json))(?:(?:\s*\.\s*)|\s*)([^}]*)\s*\}\}/g;

// Detects unsupported dynamic patterns that must fall back to runtime resolution
const UNSUPPORTED_PATTERNS = /\$parentStore|\$env|\$execution/;

/** Detect interpolation that the compiled slot resolver would leave as literal text. */
export function hasUnsupportedSlotTemplates(value: unknown): boolean {
  if (typeof value === "string") {
    return value.includes("{{") && value.replace(TEMPLATE_REGEX, "").includes("{{");
  }
  return value !== null && typeof value === "object"
    && Object.values(value).some(hasUnsupportedSlotTemplates);
}

type AccessorFn = (allNodeData: Record<string, any>) => any;

export interface CompiledNodeParams {
  hasTemplates: boolean;
  /** For nodes with zero templates — just return these directly */
  staticParams?: Record<string, any>;
  /** For nodes with templates — resolves all params in one call */
  resolve?: (
    allNodeData: Record<string, any>,
    input: any,
  ) => Record<string, any>;
  /** Optional reusable result object for hot-path compiled resolution */
  reusableResult?: Record<string, any>;
  /** Node IDs referenced by template expressions for slot-based resolution */
  templateDeps?: string[];
  /** Keys that need runtime fallback resolution (unsupported patterns) */
  fallbackKeys?: string[];
}

/**
 * Resolve a display name / label to a node ID at compile time.
 * Same logic as resolveNodeKey in resolveReferences.ts but executed once.
 */
function resolveNodeKeyStatic(
  nodeName: string,
  nodeIdSet: Set<string>,
  nodes: WorkflowNode[],
): string {
  nodeName = nodeName.trim();
  if (!nodeName) return nodeName;
  if (nodeIdSet.has(nodeName)) return nodeName;
  return resolveNodeAlias(nodeName, nodes);
}

/**
 * Build a one-shot shape extractor that caches the data path on first call.
 * Eliminates repeated pickJsonSource probing after the first bar.
 */
function buildShapeExtractor(sample: any): (d: any) => any {
  if (sample == null || isNodeResult(sample)) return pickJsonSource;
  if (sample.json !== undefined) return (d: any) => d.json;
  if (sample.output?.json !== undefined) return (d: any) => d.output.json;
  if (sample.output !== undefined) return (d: any) => d.output;
  if (sample.input?.json !== undefined) return (d: any) => d.input.json;
  if (sample.input !== undefined) return (d: any) => d.input;
  if (sample.data?.output?.json !== undefined)
    return (d: any) => d.data.output.json;
  if (sample.data?.output !== undefined) return (d: any) => d.data.output;
  if (sample.data?.input?.json !== undefined)
    return (d: any) => d.data.input.json;
  if (sample.data?.input !== undefined) return (d: any) => d.data.input;
  return (d: any) => d;
}

/**
 * Format a value for mixed-string interpolation.
 */
function formatMixedValue(val: any): string {
  if (val === undefined || val === null) return "undefined";
  if (val instanceof Date) return val.toISOString();
  if (typeof val === "object" && val !== null) return JSON.stringify(val);
  return String(val);
}

/**
 * Build a fast property accessor from a path like:
 * - data.window[0:5].high
 * - data.values[-1].close
 * - data.window[0:5][-1]
 */
function buildPathAccessor(path: string): ((obj: any) => any) | null {
  if (!path) return (obj: any) => obj;

  type Segment =
    | { type: "KEY"; key: string; numericIndex?: number }
    | { type: "INDEX"; index: number }
    | { type: "SLICE"; start: number; end?: number };

  const segmentParts = path.match(/[^.[\]]+|\[[^\]]+\]/g);
  if (!segmentParts || segmentParts.length === 0) return (obj: any) => obj;

  const segments: Segment[] = [];
  const addKey = (key: string) => {
    segments.push({
      type: "KEY",
      key,
      ...(/^-?\d+$/.test(key) ? { numericIndex: Number(key) } : {}),
    });
  };
  for (const part of segmentParts) {
    if (!part.startsWith("[")) {
      addKey(part);
      continue;
    }

    const sliceMatch = part.match(/^\[(-?\d+):(-?\d*)\]$/);
    if (sliceMatch) {
      const start = Number(sliceMatch[1]);
      const endRaw = sliceMatch[2];
      segments.push({
        type: "SLICE",
        start,
        ...(endRaw !== "" ? { end: Number(endRaw) } : {}),
      });
      continue;
    }

    const openSliceMatch = part.match(/^\[:(-?\d+)\]$/);
    if (openSliceMatch) {
      segments.push({
        type: "SLICE",
        start: 0,
        end: Number(openSliceMatch[1]),
      });
      continue;
    }

    const indexMatch = part.match(/^\[(-?\d+)\]$/);
    if (indexMatch) {
      segments.push({ type: "INDEX", index: Number(indexMatch[1]) });
      continue;
    }

    const keyMatch = part.match(/^\[(["'])[^"']+\1\]$/);
    if (keyMatch) {
      addKey(part.slice(2, -2));
      continue;
    }

    return null;
  }

  const applySegments = (value: any, restSegments: Segment[]): any => {
    let current = value;

    for (const segment of restSegments) {
      if (current == null) return undefined;
      if (segment.type === "KEY") {
        const index = Array.isArray(current) && segment.numericIndex !== undefined
          ? segment.numericIndex < 0 ? current.length + segment.numericIndex : segment.numericIndex
          : segment.key;
        current = current[index];
        continue;
      }

      if (segment.type === "INDEX") {
        const index = Array.isArray(current) && segment.index < 0
          ? current.length + segment.index
          : segment.index;
        current = current[index];
        continue;
      }

      if (!Array.isArray(current)) return undefined;

      current =
        segment.end === undefined
          ? current.slice(segment.start)
          : current.slice(segment.start, segment.end);
    }

    return current;
  };

  return (obj: any) => {
    let current = obj;

    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];

      if (current == null) return undefined;
      if (segment.type === "KEY") {
        const index = Array.isArray(current) && segment.numericIndex !== undefined
          ? segment.numericIndex < 0 ? current.length + segment.numericIndex : segment.numericIndex
          : segment.key;
        current = current[index];
        continue;
      }

      if (segment.type === "INDEX") {
        const index = Array.isArray(current) && segment.index < 0
          ? current.length + segment.index
          : segment.index;
        current = current[index];
        continue;
      }

      if (!Array.isArray(current)) return undefined;

      current =
        segment.end === undefined
          ? current.slice(segment.start)
          : current.slice(segment.start, segment.end);

      const rest = segments.slice(i + 1);
      if (rest.length === 0) return current;

      return current.map((item: any) => applySegments(item, rest));
    }

    return current;
  };
}

/**
 * Compile a single template string into an accessor function.
 *
 * For a pure template (entire string is one {{ }} expression), the accessor
 * preserves the original type (number, object, etc.).
 *
 * For mixed strings ("prefix {{ X }} suffix"), the accessor returns a string
 * with interpolated values.
 *
 * Returns null if the template uses unsupported patterns and must fall back
 * to runtime resolution.
 */
function compileTemplate(
  templateStr: string,
  nodeIdSet: Set<string>,
  nodes: WorkflowNode[],
): { accessor: AccessorFn; deps: Set<string> } | null {
  // Dynamic bounds need the runtime input and the shared expression budget.
  if (compileComputedSliceReference(templateStr)) return null;
  // Check for unsupported dynamic patterns
  if (UNSUPPORTED_PATTERNS.test(templateStr)) return null;

  // Collect all matches
  const matches: Array<{
    fullMatch: string;
    start: number;
    end: number;
    accessor: AccessorFn;
  }> = [];
  const deps = new Set<string>();

  let m: RegExpExecArray | null;
  TEMPLATE_REGEX.lastIndex = 0;

  while ((m = TEMPLATE_REGEX.exec(templateStr))) {
    const [full, g1, g1b, g2, g3, rawPath] = m;
    const nodeName = g1 || g1b || g2 || g3;

    const cleanPath = (rawPath || "").trim().replace(/^[.\s]+/, "");

    const pathAccessor = buildPathAccessor(cleanPath);
    if (!pathAccessor) return null;

    const resolvedId = resolveNodeKeyStatic(nodeName, nodeIdSet, nodes);
    deps.add(resolvedId);

    // let cachedExtractor: ((d: any) => any) | null = null;

    const accessor: AccessorFn = (allNodeData) => {
      const nodeData = allNodeData[resolvedId];
      if (nodeData == null) return undefined;

      // if (!cachedExtractor) {
      //   cachedExtractor = buildShapeExtractor(nodeData);
      // }

      // return pathAccessor(cachedExtractor(nodeData));
      return pathAccessor(pickJsonSource(nodeData));
    };

    matches.push({
      fullMatch: full,
      start: m.index,
      end: m.index + full.length,
      accessor,
    });
  }

  if (matches.length === 0) return null; // no templates found (shouldn't happen)

  // Pure template: entire string is a single {{ }} expression
  const isPure =
    matches.length === 1 &&
    matches[0].start === 0 &&
    matches[0].end === templateStr.length;

  if (isPure) {
    const acc = matches[0].accessor;
    const accessor = (allNodeData: Record<string, any>) => {
      const value = acc(allNodeData);
      if (value == null) return undefined;
      return value instanceof Date ? value.toISOString() : value;
    };
    return { accessor, deps };
  }

  // Mixed string: build segments for concatenation
  const segments: Array<
    | { type: "static"; value: string }
    | { type: "dynamic"; accessor: AccessorFn }
  > = [];
  let lastEnd = 0;

  for (const match of matches) {
    if (match.start > lastEnd) {
      segments.push({
        type: "static",
        value: templateStr.slice(lastEnd, match.start),
      });
    }
    segments.push({ type: "dynamic", accessor: match.accessor });
    lastEnd = match.end;
  }
  if (lastEnd < templateStr.length) {
    segments.push({ type: "static", value: templateStr.slice(lastEnd) });
  }

  // Fast path: single dynamic segment with static prefix/suffix (common case)
  if (
    segments.length === 3 &&
    segments[0].type === "static" &&
    segments[2].type === "static"
  ) {
    const prefix = (segments[0] as any).value;
    const suffix = (segments[2] as any).value;
    const acc = (segments[1] as any).accessor;
    const accessor = (allNodeData: Record<string, any>) => {
      const val = acc(allNodeData);
      return prefix + formatMixedValue(val) + suffix;
    };
    return { accessor, deps };
  }

  const accessor = (allNodeData: Record<string, any>) => {
    let result = "";
    for (const seg of segments) {
      if (seg.type === "static") {
        result += seg.value;
      } else {
        result += formatMixedValue((seg as any).accessor(allNodeData));
      }
    }
    return result;
  };
  return { accessor, deps };
}

/**
 * Recursively compile a value (mirrors resolveDeep structure).
 * Returns { compiled: true, accessor } if compilable, or { compiled: false } if fallback needed.
 */
function compileValue(
  value: any,
  nodeIdSet: Set<string>,
  nodes: WorkflowNode[],
  editFieldsRows = false,
):
  | { compiled: true; accessor: AccessorFn; deps: Set<string> }
  | { compiled: true; staticValue: any; deps: Set<string> }
  | { compiled: false } {
  if (editFieldsRows && isTypedEditFieldRow(value)) {
    const deps = new Set<string>();
    if (value.valueMode === "expression") {
      const template = compileEditTemplate(String(value.value ?? ""), TYPED_EXPRESSION_FEATURES);
      // The compiled backtest VM has no run-local variable context.
      if (template.hasVariables) return { compiled: false };
      for (const name of template.nodeReferences)
        deps.add(resolveNodeKeyStatic(name, nodeIdSet, nodes));
    }
    return { compiled: true, staticValue: value, deps };
  }
  if (typeof value === "string") {
    if (!value.includes("{{")) {
      return { compiled: true, staticValue: value, deps: new Set<string>() };
    }
    const compiledTemplate = compileTemplate(value, nodeIdSet, nodes);
    if (!compiledTemplate) return { compiled: false };
    return {
      compiled: true,
      accessor: compiledTemplate.accessor,
      deps: compiledTemplate.deps,
    };
  }

  if (Array.isArray(value)) {
    const compiledItems: Array<{
      accessor?: AccessorFn;
      staticValue?: any;
      deps: Set<string>;
    }> = [];
    const deps = new Set<string>();
    for (const item of value) {
      const result = compileValue(item, nodeIdSet, nodes, editFieldsRows);
      if (!result.compiled) return { compiled: false };
      compiledItems.push(result as any);
      for (const dep of (result as any).deps) deps.add(dep);
    }
    // Check if all items are static
    const allStatic = compiledItems.every((c) => "staticValue" in c);
    if (allStatic) {
      return {
        compiled: true,
        staticValue: compiledItems.map((c) => (c as any).staticValue),
        deps,
      };
    }
    return {
      compiled: true,
      deps,
      accessor: (allNodeData) =>
        compiledItems.map((c) =>
          "accessor" in c
            ? (c as any).accessor(allNodeData)
            : (c as any).staticValue,
        ),
    };
  }

  if (value !== null && typeof value === "object") {
    const entries = parameterEntries(value);
    const compiledEntries: Array<{
      key: string;
      accessor?: AccessorFn;
      staticValue?: any;
      deps: Set<string>;
    }> = [];
    const deps = new Set<string>();
    for (const [k, v] of entries) {
      const result = isFixedField(value, k)
        ? { compiled: true as const, staticValue: v, deps: new Set<string>() }
        : compileValue(v, nodeIdSet, nodes);
      if (!result.compiled) return { compiled: false };
      compiledEntries.push({ key: k, ...(result as any) });
      for (const dep of (result as any).deps) deps.add(dep);
    }
    const allStatic = compiledEntries.every((c) => "staticValue" in c);
    if (allStatic) {
      const staticObj: Record<string, any> = {};
      for (const c of compiledEntries)
        staticObj[c.key] = (c as any).staticValue;
      return { compiled: true, staticValue: staticObj, deps };
    }
    return {
      compiled: true,
      deps,
      accessor: (allNodeData) => {
        const result: Record<string, any> = {};
        for (const c of compiledEntries) {
          result[c.key] =
            "accessor" in c
              ? (c as any).accessor(allNodeData)
              : (c as any).staticValue;
        }
        return result;
      },
    };
  }

  // number, boolean, null, undefined — static
  return { compiled: true, staticValue: value, deps: new Set<string>() };
}

/**
 * Pre-compile all parameters for a single node.
 * Returns a CompiledNodeParams object that can resolve params without regex at runtime.
 */
export function compileNodeParams(
  node: WorkflowNode,
  nodes: WorkflowNode[],
): CompiledNodeParams {
  const nodeParams = (node as any).values || {};
  // const entries = Object.entries(nodeParams).filter(
  //   ([k]) => k !== "credential_id",
  // );
  const entries = parameterEntries(nodeParams);

  if (entries.length === 0) {
    return { hasTemplates: false, staticParams: {} };
  }

  const nodeIdSet = new Set(nodes.map((n) => n.id));

  // Try to compile all entries
  const compiledEntries: Array<{
    key: string;
    accessor?: AccessorFn;
    staticValue?: any;
    fallback?: boolean;
    deps?: Set<string>;
  }> = [];
  const templateDeps = new Set<string>();

  let hasFallback = false;
  const isEditFieldsNode =
    node.name === "Edit Fields" ||
    node.type === "Edit Fields" ||
    node.data?.definition?.name === "Edit Fields";

  for (const [key, value] of entries) {
    const result = isEditFieldsNode && key === "fields" && nodeParams.persistent === true
      && Array.isArray(value) && value.some(isTypedEditFieldRow)
      ? { compiled: false as const }
      : isFixedField(nodeParams, key)
      ? { compiled: true as const, staticValue: value, deps: new Set<string>() }
      : compileValue(
          value,
          nodeIdSet,
          nodes,
          isEditFieldsNode && key === "fields",
        );
    if (!result.compiled) {
      // This entry can't be compiled — mark for runtime fallback
      compiledEntries.push({ key, fallback: true, staticValue: value });
      hasFallback = true;
    } else if ("accessor" in result) {
      compiledEntries.push({
        key,
        accessor: (result as any).accessor,
        deps: (result as any).deps,
      });
      for (const dep of (result as any).deps) templateDeps.add(dep);
    } else {
      compiledEntries.push({
        key,
        staticValue: (result as any).staticValue,
        deps: (result as any).deps,
      });
      for (const dep of result.deps) templateDeps.add(dep);
    }
  }

  if (compiledEntries.every(entry => !entry.accessor && !entry.fallback) && templateDeps.size === 0) {
    return {
      hasTemplates: false,
      staticParams: Object.fromEntries(compiledEntries.map(entry => [entry.key, entry.staticValue])),
    };
  }

  // Collect fallback keys explicitly
  const fallbackKeys = hasFallback
    ? compiledEntries.filter((e) => e.fallback).map((e) => e.key)
    : undefined;
  const reusableResult: Record<string, any> = Object.create(null);

  for (const entry of compiledEntries) {
    reusableResult[entry.key] = entry.staticValue ?? null;
  }

  return {
    hasTemplates: true,
    fallbackKeys,
    reusableResult,
    templateDeps: Array.from(templateDeps),
    resolve: (allNodeData) => {
      for (const entry of compiledEntries) {
        if (entry.fallback) {
          // Will be handled by the engine's resolveDeep fallback
          reusableResult[entry.key] = entry.staticValue;
        } else if (entry.accessor) {
          reusableResult[entry.key] = entry.accessor(allNodeData);
        } else {
          reusableResult[entry.key] = entry.staticValue;
        }
      }
      return reusableResult;
    },
  };
}

/**
 * Pre-compile all nodes in a workflow.
 * Returns a Map from nodeId to CompiledNodeParams.
 */
export function preCompileAllNodes(
  nodes: WorkflowNode[],
): Map<string, CompiledNodeParams> {
  const compiled = new Map<string, CompiledNodeParams>();
  for (const node of nodes) {
    try {
      compiled.set(node.id, compileNodeParams(node, nodes));
    } catch (e) {
      // If compilation fails for a node, skip it — runtime fallback will handle it
      console.warn(`Template compilation failed for node ${node.id}:`, e);
    }
  }
  return compiled;
}

// ─────────────────────────────────────────────────────────────────────────────
// Slot-based param compilation for Compiled Plan VM
// ─────────────────────────────────────────────────────────────────────────────

type SlotParamResolver = (slots: any[]) => Record<string, any>;

/**
 * Rewire a CompiledNodeParams so that template accessors read from
 * `slots[slotIndex]` instead of `allNodeData[nodeName]`.
 *
 * Returns null if the node has fallback keys (unsupported patterns)
 * or is otherwise ineligible for slot-based compilation.
 *
 * For static params (no templates), returns a function that always
 * returns the static object (zero per-bar cost).
 */
export function compileParamsToSlots(
  compiled: CompiledNodeParams | null,
  slotMap: Map<string, number>,
  templateDeps?: string[],
): SlotParamResolver | null {
  // Compilation failures must use runtime resolution, including its diagnostics.
  if (!compiled) return null;

  // Has fallback keys — can't compile to slots
  if (compiled.fallbackKeys && compiled.fallbackKeys.length > 0) {
    return null;
  }

  // No templates — return static params directly
  if (!compiled.hasTemplates) {
    const staticParams = compiled.staticParams!;
    return () => staticParams;
  }

  // Has templates — need to rewire the resolve function
  if (!compiled.resolve) {
    return null;
  }

  // Build a static slot lookup list once at compile time.
  // Runtime resolver just refreshes a reusable plain object from slots[],
  // avoiding Proxy creation/inspection overhead on every bar.
  const deps: Array<[string, number]> = [];
  const depNames =
    templateDeps && templateDeps.length > 0
      ? templateDeps
      : Array.from(slotMap.keys());
  for (let i = 0; i < depNames.length; i++) {
    const name = depNames[i];
    const slotIdx = slotMap.get(name);
    if (slotIdx !== undefined) deps.push([name, slotIdx]);
  }

  const lookup: Record<string, any> = Object.create(null);

  return (slots: any[]) => {
    for (let i = 0; i < deps.length; i++) {
      const [name, slotIdx] = deps[i];
      lookup[name] = slots[slotIdx];
    }
    return compiled.resolve!(lookup, slots);
  };
}
