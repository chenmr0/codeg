import type { QueryBuilder } from './db/queries';
import type { GraphTraverser } from './graph/traversal';
import type { UpstreamIndexMethods } from './index-methods';
import type { NamedCopybook } from './graph/cobol-copybooks';
import type { FileRecord, Node, UnresolvedReference } from './types';
export interface ExploreGraph extends Pick<QueryBuilder,
 'getNodesByName' | 'getNodesByNamePrefix' | 'getNodesByIds' | 'getOutgoingEdgesFrom' | 'getIncomingEdgesTo' |
 'searchNodes' | 'getOutgoingEdges' | 'getIncomingEdges' | 'getChildren' |
 'getExploreMissDiagnostics' | 'getProjectNameTokens' | 'getStats'>,
 Pick<GraphTraverser, 'getCallers' | 'getCallees' | 'getTypeHierarchy'>,
 Pick<UpstreamIndexMethods, 'findRelevantContext' | 'getSegmentMatches'> {
 getNodesByNameSubstring(name: string, options?: Parameters<QueryBuilder['findNodesByNameSubstring']>[1]): Node[];
 getNodesInFile: QueryBuilder['getNodesByFile'];
 getNode: QueryBuilder['getNodeById'];
 findNamedCopybooks(query: string): NamedCopybook[];
 getUnseenNames(names: readonly string[]): string[];
 getUnlinkedReferencesNamed(name: string, limit?: number): { refs: UnresolvedReference[]; total: number };
 getUnlinkedReferencesWritten(names: readonly string[], limit?: number): UnresolvedReference[];
 getProjectRoot(): string;
 getFile(path: string): FileRecord | null;
 getFiles(): FileRecord[];
 /** Hash-verified bytes shared within this exploration only. */
 getVerifiedSource?(path: string): string | undefined;
 /** Optional glossary expansion summary from the most recent findRelevantContext call. */
 getLastGlossaryExpansion?(): {
  banner: string;
  hintLine: string;
  expandedStems: string[];
  routedScopes: string[];
  seedNodeIds: string[];
 } | null;
 generatedFilePredicate(paths: Iterable<string>): (path: string) => boolean;
 ambientDeclarationFilePredicate(paths: Iterable<string>): (path: string) => boolean;
}
export default ExploreGraph;
