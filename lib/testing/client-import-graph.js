import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const IMPORT_PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /^\s*import\s+["']([^"']+)["']/gm,
];

const LOCAL_EXTENSIONS = ["", ".js", ".jsx", ".mjs", ".cjs"];

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

export function extractImportSpecifiers(source) {
  const text = stripComments(source);
  const specs = new Set();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(text))) {
      specs.add(match[1]);
    }
  }
  return [...specs];
}

function isFile(candidate) {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function resolveLocal(fromFile, spec, root) {
  let base;
  if (spec.startsWith("@/")) {
    base = path.join(root, spec.slice(2));
  } else if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }

  const candidates = [
    base,
    ...LOCAL_EXTENSIONS.filter(Boolean).map((ext) => base + ext),
    ...LOCAL_EXTENSIONS.filter(Boolean).map((ext) => path.join(base, "index" + ext)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && isFile(candidate)) return path.resolve(candidate);
  }
  throw new Error(`Unresolved import ${spec} from ${fromFile}`);
}

export function posixRelative(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

/**
 * Walk static ESM imports from a client entry, stopping at packages.
 * Local files that cannot be resolved fail closed.
 */
export function walkClientImportGraph(entryRelativePath, { root = process.cwd() } = {}) {
  const entry = path.resolve(root, entryRelativePath);
  if (!isFile(entry)) throw new Error(`Missing client entry: ${entryRelativePath}`);

  const queue = [entry];
  const files = new Set();
  const specifiers = new Set();
  const edges = [];

  while (queue.length > 0) {
    const file = queue.shift();
    if (files.has(file)) continue;
    files.add(file);
    const source = readFileSync(file, "utf8");
    for (const spec of extractImportSpecifiers(source)) {
      specifiers.add(spec);
      edges.push({ from: posixRelative(root, file), spec });
      if (spec.endsWith(".css") || spec.endsWith(".json")) continue;
      const resolved = resolveLocal(file, spec, root);
      if (resolved) queue.push(resolved);
    }
  }

  return {
    entry: posixRelative(root, entry),
    files: [...files].map((file) => posixRelative(root, file)).sort(),
    specifiers: [...specifiers].sort(),
    edges,
  };
}
