import {
	adjacency,
	artifacts,
	type KgDb,
	kgEvents,
	nodeContexts,
	nodeStats,
	nodes,
	triples,
} from '@0xintuition/database-kg';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { TermRef } from './term-input';

export class ErasureError extends Error {}

// Every dependent nested triple is included. Reject the entire operation if
// another account or the chain owns any dependent term; never partially erase.
export async function eraseTerm(db: KgDb, ref: TermRef, accountId: string) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`LOCK TABLE kg.nodes, kg.triples IN SHARE ROW EXCLUSIVE MODE`);
		const table = ref.type === 'node' ? nodes : triples;
		const [root] = await tx
			.select({ id: table.id, createdBy: table.createdBy, isOnchain: table.isOnchain })
			.from(table)
			.where(eq(table.id, ref.id))
			.limit(1);
		if (!root) return { deleted: false, triples: 0 };
		if (root.createdBy !== accountId || root.isOnchain) throw new ErasureError('term_not_erasable');
		const pending: TermRef[] = [ref];
		const removedTriples = new Set<string>(ref.type === 'triple' ? [ref.id] : []);
		while (pending.length) {
			const current = pending.shift()!;
			const dependents = await tx
				.select({ id: triples.id, createdBy: triples.createdBy, isOnchain: triples.isOnchain })
				.from(triples)
				.where(
					or(
						and(eq(triples.subjectType, current.type), eq(triples.subjectId, current.id)),
						and(eq(triples.predicateType, current.type), eq(triples.predicateId, current.id)),
						and(eq(triples.objectType, current.type), eq(triples.objectId, current.id)),
						eq(triples.siblingTripleId, current.id)
					)
				);
			for (const term of dependents) {
				if (term.createdBy !== accountId || term.isOnchain)
					throw new ErasureError('dependent_term_not_erasable');
				if (!removedTriples.has(term.id)) {
					removedTriples.add(term.id);
					pending.push({ type: 'triple', id: term.id });
				}
			}
			if (removedTriples.size > 10_000) throw new ErasureError('dependent_graph_too_large');
		}
		const ids = [...removedTriples];
		const affectedNodes = new Set<string>(ref.type === 'node' ? [ref.id] : []);
		if (ids.length) {
			const rows = await tx.select().from(triples).where(inArray(triples.id, ids));
			for (const row of rows) {
				if (row.subjectType === 'node') affectedNodes.add(row.subjectId);
				if (row.predicateType === 'node') affectedNodes.add(row.predicateId);
				if (row.objectType === 'node') affectedNodes.add(row.objectId);
			}
		}
		const artifactIds =
			ref.type === 'node'
				? (
						await tx
							.select({ id: artifacts.id })
							.from(artifacts)
							.where(eq(artifacts.nodeId, ref.id))
					).map((row) => row.id)
				: [];
		const eventIds = [...ids, ...artifactIds, ref.id];
		await tx.delete(kgEvents).where(inArray(kgEvents.entityId, eventIds));
		if (affectedNodes.size)
			await tx.delete(nodeStats).where(inArray(nodeStats.nodeId, [...affectedNodes]));
		if (ids.length) {
			await tx.delete(adjacency).where(inArray(adjacency.tripleId, ids));
			// Degree projections are disposable and must not expose stale links.
			await tx.delete(triples).where(inArray(triples.id, ids));
		}
		if (ref.type === 'node') {
			await tx.delete(nodeContexts).where(eq(nodeContexts.nodeId, ref.id));
			await tx.delete(artifacts).where(eq(artifacts.nodeId, ref.id));
			await tx.delete(nodes).where(eq(nodes.id, ref.id));
		}
		return { deleted: true, triples: ids.length };
	});
}
