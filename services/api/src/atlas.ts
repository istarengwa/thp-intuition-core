import { type KgDb, kgEvents, nodes, triples } from '@0xintuition/database-kg';
import {
	ensureNode,
	ensureTripleWithCreation,
	type KgActionRef,
	kgAtomId,
	kgTripleId,
	nodeRef,
	type TripleInput,
	tripleRef,
} from '@0xintuition/database-kg/actions';
import { and, eq, inArray, sql } from 'drizzle-orm';

const SOURCE = 'thp-atlas';
const atom = (key: string, name: string, type = 'Thing') =>
	JSON.stringify({ '@type': type, identifier: `thp:${key}`, name });
const ROOT = atom('community', 'Communauté THP');
const MEMBER = atom('relation:atlas-member', 'figure dans l’Atlas');
const CREATED = atom('relation:atlas-created', 'a créé');
const PUBLISHED = atom('relation:atlas-published', 'publié dans');
const COHORT = atom('relation:atlas-cohort', 'a pour promotion');

export class InvalidAtlasRequest extends Error {}
function check(ok: unknown): asserts ok {
	if (!ok) throw new InvalidAtlasRequest();
}

type Proof = { id: string; tree: unknown };
type Subject = { uid: string; projects: string[]; cohort?: number; proofs?: Proof[] };

function assertions(input: Subject) {
	check(
		input &&
			typeof input.uid === 'string' &&
			/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.uid)
	);
	check(Array.isArray(input.projects) && input.projects.length <= 40);
	const atoms = new Map<string, string>();
	function term(data: string) {
		const id = kgAtomId(data);
		atoms.set(id, data);
		return nodeRef(id);
	}
	const person = term(JSON.stringify({ '@type': 'Person', identifier: input.uid }));
	const root = term(ROOT);
	const links = new Map<string, TripleInput>();
	function link(subject: KgActionRef, relation: string, object: KgActionRef) {
		const edge = { subject, predicate: term(relation), object };
		const id = kgTripleId(edge);
		links.set(id, edge);
		return tripleRef(id);
	}
	const membership = link(person, MEMBER, root);
	const cohort = input.cohort;
	if (cohort !== undefined) {
		check(Number.isSafeInteger(cohort) && cohort > 0 && cohort < 100000);
		link(person, COHORT, term(atom(`promotion:${cohort}`, `Promotion ${cohort}`)));
	}
	for (const key of input.projects) {
		check(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
		const project = term(atom(`community-app:${key}`, 'Application THP', 'SoftwareApplication'));
		link(link(person, CREATED, project), PUBLISHED, root);
	}
	return { person, root, membership, atoms, links, uri: `thp:atlas:${person.id}` };
}

export async function setupAtlas(db: KgDb, account: string) {
	const id = await ensureNode(db, {
		rawType: 'json',
		classificationType: 'Unknown',
		data: ROOT,
		createdBy: account,
	});
	const [node] = await db
		.select({ id: nodes.id })
		.from(nodes)
		.where(and(eq(nodes.id, id), eq(nodes.status, 'active'), eq(nodes.visibility, 'public')));
	check(node);
	return { root: node.id };
}

// Replace only the issuing account's Atlas assertions, never its credentials or Person.
export async function syncAtlas(db: KgDb, account: string, input: Subject & { publish: boolean }) {
	check(typeof input?.publish === 'boolean');
	const spec = assertions(input);
	return db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${spec.uri}))`);
		const scope = and(
			eq(triples.source, SOURCE),
			eq(triples.sourceUri, spec.uri),
			eq(triples.createdBy, account)
		);
		if (input.publish) {
			const [person] = await tx
				.select()
				.from(nodes)
				.where(
					and(
						eq(nodes.id, spec.person.id),
						eq(nodes.status, 'active'),
						eq(nodes.visibility, 'public')
					)
				)
				.for('share');
			check(person && person.data === spec.atoms.get(spec.person.id));
			for (const [id, data] of spec.atoms) {
				if (id !== spec.person.id)
					await ensureNode(tx, {
						rawType: 'json',
						classificationType: 'Unknown',
						data,
						createdBy: account,
					});
			}
			const active = await tx
				.select({ id: nodes.id })
				.from(nodes)
				.where(
					and(
						inArray(nodes.id, [...spec.atoms.keys()]),
						eq(nodes.status, 'active'),
						eq(nodes.visibility, 'public')
					)
				)
				.for('share');
			check(active.length === spec.atoms.size);
			for (const [id, edge] of spec.links) {
				const created = await ensureTripleWithCreation(tx, {
					...edge,
					createdBy: account,
					source: SOURCE,
					sourceUri: spec.uri,
				});
				if (created.created)
					await tx.insert(kgEvents).values({
						id: crypto.randomUUID(),
						eventTime: new Date(),
						entityKind: 'triple',
						entityId: id,
						actorId: account,
						eventType: 'atlas.publish',
					});
			}
		}
		const owned = await tx.select().from(triples).where(scope).for('update');
		if (input.publish) {
			const active = new Set(owned.filter((t) => t.status === 'active').map((t) => t.id));
			for (const id of spec.links.keys()) check(active.has(id));
		}
		for (const row of owned) {
			const visible = input.publish && spec.links.has(row.id);
			const visibility = visible ? 'public' : 'unlisted';
			if (row.visibility === visibility) continue;
			await tx
				.update(triples)
				.set({ visibility })
				.where(and(scope, eq(triples.id, row.id)));
			await tx.insert(kgEvents).values({
				id: crypto.randomUUID(),
				eventTime: new Date(),
				entityKind: 'triple',
				entityId: row.id,
				actorId: account,
				eventType: visible ? 'atlas.publish' : 'atlas.withdraw',
			});
		}
		return { published: input.publish, root: spec.root.id };
	});
}

// Recompute nested ids from the exact stored certification facts. Every constituent
// must still be active and listed. No raw neighbors or atom data leave this endpoint.
function proofTerms(proof: Proof, owner: string) {
	const terms = new Set<string>();
	function walk(value: unknown, depth: number): KgActionRef {
		check(depth <= 9 && terms.size < 80);
		if (typeof value === 'string') {
			check(value.length <= 4096);
			const id = kgAtomId(value);
			terms.add(id);
			return nodeRef(id);
		}
		check(Array.isArray(value) && value.length === 3);
		const id = kgTripleId({
			subject: walk(value[0], depth + 1),
			predicate: walk(value[1], depth + 1),
			object: walk(value[2], depth + 1),
		});
		terms.add(id);
		return tripleRef(id);
	}
	check(proof && Array.isArray(proof.tree));
	const result = walk(proof.tree, 0);
	check(terms.has(owner) && result.id === proof.id);
	return { id: result.id, terms };
}

export async function projectAtlas(db: KgDb, account: string, members: Subject[]) {
	check(Array.isArray(members) && members.length <= 25);
	let count = 0;
	const ids = new Set<string>([kgAtomId(ROOT)]);
	const requests = members.map((member) => {
		const spec = assertions(member);
		check(Array.isArray(member.proofs));
		count += member.proofs.length;
		check(count <= 100);
		const proofs = member.proofs.map((proof) => proofTerms(proof, spec.person.id));
		for (const id of [...spec.atoms.keys(), ...spec.links.keys()]) ids.add(id);
		for (const proof of proofs) for (const id of proof.terms) ids.add(id);
		return { spec, proofs };
	});
	const keys = [...ids];
	return db.transaction(
		async (tx) => {
			const atoms = await tx
				.select({ id: nodes.id })
				.from(nodes)
				.where(
					and(inArray(nodes.id, keys), eq(nodes.status, 'active'), eq(nodes.visibility, 'public'))
				);
			const links = await tx
				.select({
					id: triples.id,
					owner: triples.createdBy,
					uri: triples.sourceUri,
					source: triples.source,
				})
				.from(triples)
				.where(
					and(
						inArray(triples.id, keys),
						eq(triples.status, 'active'),
						eq(triples.visibility, 'public')
					)
				);
			const active = new Set([...atoms, ...links].map((row) => row.id));
			const owned = new Map(
				links
					.filter((row) => row.owner === account && row.source === SOURCE)
					.map((row) => [row.id, row.uri])
			);
			const results = requests.map(({ spec, proofs }) => {
				const listed =
					[...spec.links.keys()].every((id) => owned.get(id) === spec.uri) &&
					[...spec.atoms.keys()].every((id) => active.has(id));
				return {
					listed,
					proofs: listed
						? proofs.filter((p) => [...p.terms].every((id) => active.has(id))).map((p) => p.id)
						: [],
				};
			});
			return { ready: active.has(kgAtomId(ROOT)), results };
		},
		{ isolationLevel: 'repeatable read', accessMode: 'read only' }
	);
}
