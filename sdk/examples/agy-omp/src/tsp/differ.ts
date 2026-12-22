import type { TspNode, TspOp } from './types.ts';

const TEXT_KINDS = new Set([
   'text',
   'md',
   'code',
   'ansi',
   'math',
   'editor',
   'input',
   'shimmer',
   'el',
]);

/**
 * Computes the minimal list of TSP frame ops to transform `prev` into `next`
 * under `parentId`. Uses `text append` when a text-kind node grows by a suffix
 * so streaming Markdown and tool outputs stay incremental.
 */
export function diffChildren(
   parentId: string,
   prev: TspNode[],
   next: TspNode[],
   ops: TspOp[] = []
): TspOp[] {
   const prevById = new Map<string, TspNode>();
   for (const node of prev) prevById.set(node.id, node);

   const nextIds = new Set<string>();
   for (const node of next) nextIds.add(node.id);

   // 1. Delete removed nodes
   const survivingPrev: TspNode[] = [];
   for (const node of prev) {
      if (!nextIds.has(node.id)) {
         ops.push(['del', node.id]);
      } else {
         survivingPrev.push(node);
      }
   }

   // 2. Replace nodes whose kind changed (delete + re-add)
   const survivingById = new Map<string, TspNode>();
   const keptOrder: string[] = [];
   for (const node of survivingPrev) {
      const target = next.find(n => n.id === node.id)!;
      if (node.k !== target.k) {
         ops.push(['del', node.id]);
      } else {
         survivingById.set(node.id, node);
         keptOrder.push(node.id);
      }
   }

   // 3. Insert new nodes & move reordered nodes in reverse order so `before` id is already mounted
   // Walk right-to-left: track the next sibling id that is already in place
   let nextSiblingId: string | null = null;
   const currentOrder = [...keptOrder];

   for (let i = next.length - 1; i >= 0; i--) {
      const node = next[i];
      const existing = survivingById.get(node.id);
      if (!existing) {
         ops.push(['add', node.id, parentId, nextSiblingId, node]);
         const insertAt = nextSiblingId ? currentOrder.indexOf(nextSiblingId) : currentOrder.length;
         currentOrder.splice(insertAt === -1 ? currentOrder.length : insertAt, 0, node.id);
      } else {
         const curIdx = currentOrder.indexOf(node.id);
         const expectedAfter = curIdx + 1 < currentOrder.length ? currentOrder[curIdx + 1] : null;
         if (expectedAfter !== nextSiblingId) {
            ops.push(['move', node.id, parentId, nextSiblingId]);
            currentOrder.splice(curIdx, 1);
            const newIdx = nextSiblingId
               ? currentOrder.indexOf(nextSiblingId)
               : currentOrder.length;
            currentOrder.splice(newIdx === -1 ? currentOrder.length : newIdx, 0, node.id);
         }
      }
      nextSiblingId = node.id;
   }

   // 4. Diff props and children of surviving nodes
   for (const nextNode of next) {
      const prevNode = survivingById.get(nextNode.id);
      if (!prevNode) continue;
      diffNode(prevNode, nextNode, ops);
   }

   return ops;
}

export function diffNode(prev: TspNode, next: TspNode, ops: TspOp[]): void {
   const prevProps = prev.p ?? {};
   const nextProps = next.p ?? {};
   const isTextKind = TEXT_KINDS.has(next.k);

   const patch: Record<string, unknown> = {};
   let hasPatch = false;
   let textOp: TspOp | null = null;

   const allKeys = new Set([...Object.keys(prevProps), ...Object.keys(nextProps)]);
   for (const key of allKeys) {
      const a = prevProps[key];
      const b = nextProps[key];

      if (key === 'text' && isTextKind && typeof a === 'string' && typeof b === 'string') {
         if (a === b) continue;
         if (b.startsWith(a) && b.length > a.length) {
            textOp = ['text', next.id, 'append', b.slice(a.length)];
         } else {
            textOp = ['text', next.id, 'replace', b];
         }
         continue;
      }

      if (b === undefined) {
         if (a !== undefined) {
            patch[key] = null;
            hasPatch = true;
         }
         continue;
      }

      if (!deepEqual(a, b)) {
         patch[key] = b;
         hasPatch = true;
      }
   }

   if (textOp) ops.push(textOp);
   if (hasPatch) ops.push(['set', next.id, patch]);

   const prevKids = prev.c ?? [];
   const nextKids = next.c ?? [];
   if (prevKids.length > 0 || nextKids.length > 0) {
      diffChildren(next.id, prevKids, nextKids, ops);
   }
}

export function deepEqual(a: unknown, b: unknown): boolean {
   if (Object.is(a, b)) return true;
   if (typeof a !== typeof b || a === null || b === null) return false;
   if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
         if (!deepEqual(a[i], b[i])) return false;
      }
      return true;
   }
   if (typeof a === 'object') {
      const ao = a as Record<string, unknown>;
      const bo = b as Record<string, unknown>;
      const ak = Object.keys(ao);
      const bk = Object.keys(bo);
      if (ak.length !== bk.length) return false;
      for (const k of ak) {
         if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
         if (!deepEqual(ao[k], bo[k])) return false;
      }
      return true;
   }
   return false;
}
