import type { Node } from '../types';
import { CALL_PATH_MAX_CALLS, type CallPathResult } from './call-path';

/** One presentation shared by CLI and MCP. JSON is only requested by CLI. */
export function formatCallPath(result: CallPathResult, from: Node, to: Node) {
  const calls = result.hops.filter(hop => !hop.binding);
  const full = (node: Node) => node.qualifiedName || node.name;
  const short = (node: Node) => full(node).split('::').slice(-2).join('::');
  const names = new Map<string, Set<string>>();
  for (const node of [from, to, ...calls.flatMap(hop => [hop.from, hop.to])]) {
    const group = names.get(short(node)) ?? new Set<string>();
    group.add(full(node)); names.set(short(node), group);
  }
  const label = (node: Node) => names.get(short(node))!.size > 1 ? full(node) : short(node);
  const summary = (node: Node) => ({ name: full(node), file: node.filePath, line: node.startLine });
  const status = result.status === 'found' ? 'PATH_FOUND' : result.status === 'not_found' ? 'PATH_NOT_FOUND_IN_INDEX' : 'PATH_SEARCH_INCOMPLETE';
  const json = {
    status, reason: result.reason, from: summary(from), to: summary(to),
    callCount: calls.length,
    nodes: result.status === 'found' ? [summary(calls[0]?.from ?? from), ...calls.map(hop => summary(hop.to))] : [],
    calls: calls.map(hop => ({ file: hop.from.filePath, line: hop.edge.line ?? null, inferred: hop.edge.provenance === 'heuristic' })),
  };
  if (result.status === 'found') {
    const text = [`从静态索引找到调用路径 · ${calls.length} 次调用`];
    if (calls.length) {
      text.push('位置表示该函数调用下一步的位置。', '');
      calls.forEach((hop, index) => {
        const node = index === 0 ? hop.from : calls[index - 1]!.to;
        text.push(`${index === 0 ? '' : '  → '}${label(node)} [${hop.from.filePath}:${hop.edge.line ?? '未知'}]${hop.edge.provenance === 'heuristic' ? '（推断，仅为索引定位）' : ''}`);
      });
      text.push(`  → ${label(calls[calls.length - 1]!.to)}`);
    } else text.push('', label(from), '', '起点与终点是同一个逻辑函数，无需经过调用。');
    return { text: text.join('\n'), json };
  }
  const depthLimited = result.reason === 'depth_limit';
  const title = depthLimited ? `在 ${CALL_PATH_MAX_CALLS} 次调用范围内未找到路径` :
    result.status === 'not_found' ? '当前静态索引中未找到调用路径' : '调用路径搜索未完成';
  const reason = depthLimited ? '已达到搜索深度上限，更深处可能存在路径。' :
    result.status === 'not_found' ? '这不代表运行时一定没有调用关系。' :
    result.reason === 'relationship_coverage_unverified' || result.reason === 'missing_index_node'
      ? '索引关系尚不完整或未经验证，暂时无法判断是否存在路径。'
      : '已达到搜索预算，暂时无法判断是否存在路径。';
  return { text: [title, '', `${label(from)} → ${label(to)}`, '', reason].join('\n'), json };
}
