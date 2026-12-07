import { describe, expect, it } from 'vitest';
import { CARD_H, CARD_W, buildLayout } from './architectureLayout';
import { TIERS } from '../data/tiers';

describe('architecture map geometry', () => {
  for (const tier of TIERS) {
    it(`keeps every ${tier.id} node inside the canvas`, () => {
      const layout = buildLayout(tier);
      const ids = new Set<string>();
      const problems: string[] = [];

      for (const node of layout.nodes) {
        if (ids.has(node.id)) problems.push(`duplicate id: ${node.id}`);
        ids.add(node.id);

        if (node.x < 0 || node.y < 0) problems.push(`negative position: ${node.id}`);
        if (node.x + CARD_W > layout.width) problems.push(`overflows width: ${node.id}`);
        if (node.y + CARD_H > layout.height) problems.push(`overflows height: ${node.id}`);
      }

      expect(problems).toEqual([]);
    });

    it(`keeps ${tier.id} nodes from overlapping`, () => {
      const layout = buildLayout(tier);
      const overlaps: string[] = [];

      for (let i = 0; i < layout.nodes.length; i += 1) {
        for (let j = i + 1; j < layout.nodes.length; j += 1) {
          const a = layout.nodes[i];
          const b = layout.nodes[j];
          const intersects =
            a.x < b.x + CARD_W &&
            a.x + CARD_W > b.x &&
            a.y < b.y + CARD_H &&
            a.y + CARD_H > b.y;
          if (intersects) overlaps.push(`${a.id} / ${b.id}`);
        }
      }

      expect(overlaps).toEqual([]);
    });

    it(`resolves every ${tier.id} edge endpoint`, () => {
      const layout = buildLayout(tier);
      const ids = new Set(layout.nodes.map((node) => node.id));
      const dangling: string[] = [];

      for (const edge of layout.edges) {
        if (edge.from && !ids.has(edge.from)) dangling.push(`${edge.id}.from`);
        if (edge.to && edge.to !== 'group' && !ids.has(edge.to)) {
          dangling.push(`${edge.id}.to`);
        }
      }

      expect(dangling).toEqual([]);
    });
  }
});
