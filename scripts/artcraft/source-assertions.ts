import { expect } from "bun:test";

export function sourceIndex(source: string, anchor: string) {
  const index = source.indexOf(anchor);
  expect(index, `Missing source anchor: ${anchor}`).toBeGreaterThanOrEqual(0);

  return index;
}

export function expectSourceOrder(source: string, ...anchors: string[]) {
  let previous = -1;

  for (const anchor of anchors) {
    const index = sourceIndex(source, anchor);
    expect(index, `Out of order: ${anchor}`).toBeGreaterThan(previous);
    previous = index;
  }
}
