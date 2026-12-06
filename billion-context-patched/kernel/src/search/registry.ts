import type { SearchAlgorithm } from "./types.js";
import { substringAlgorithm } from "./algorithms/substring.js";
import { bm25CjkAlgorithm } from "./algorithms/bm25-cjk.js";

const registry = new Map<string, SearchAlgorithm>();

export function registerSearchAlgorithm(algo: SearchAlgorithm): void {
  registry.set(algo.name, algo);
}

export function getSearchAlgorithm(
  name: string,
): SearchAlgorithm | undefined {
  return registry.get(name);
}

export function listSearchAlgorithms(): SearchAlgorithm[] {
  return [...registry.values()];
}

registerSearchAlgorithm(substringAlgorithm);
registerSearchAlgorithm(bm25CjkAlgorithm);
