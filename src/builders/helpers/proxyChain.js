const RESERVED_CHAIN_TARGETS = new Set(['DIRECT', 'REJECT', 'BLOCK', 'DNS']);

function normalizeChainNode(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function isReservedTarget(name) {
    return RESERVED_CHAIN_TARGETS.has(String(name || '').trim().toUpperCase());
}

function validateChainNodes(rawNodes, label = 'proxy_chain') {
    if (!Array.isArray(rawNodes) || rawNodes.length < 2) {
        throw new Error(`each ${label} must contain at least two nodes`);
    }
    const nodes = rawNodes.map(normalizeChainNode);
    if (nodes.some((node) => !node)) {
        throw new Error(`${label} contains an empty node`);
    }
    for (const node of nodes) {
        if (isReservedTarget(node)) {
            throw new Error(`${label} cannot reference reserved policy: ${node}`);
        }
    }
    if (new Set(nodes).size !== nodes.length) {
        throw new Error(`${label} contains duplicate nodes`);
    }
    return nodes;
}

export function parseProxyChains(value) {
    if (value == null || value === '') return [];
    let parsed = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            parsed = value.split(',').map(normalizeChainNode);
        }
    }

    if (!Array.isArray(parsed)) {
        throw new Error('proxy_chain must be a comma-separated list or JSON array');
    }
    if (parsed.length === 0) return [];

    // Structured chain specs: [{ name?, nodes/hops: [...], enabled?: boolean }]
    const isObjectSpecs = parsed.every((item) => item && typeof item === 'object' && !Array.isArray(item));
    if (isObjectSpecs) {
        const result = [];
        for (const spec of parsed) {
            if (spec.enabled === false) continue;
            const hops = spec.nodes ?? spec.hops;
            const label = spec.name ? `proxy_chain "${spec.name}"` : 'proxy_chain';
            result.push(validateChainNodes(hops, label));
        }
        return result;
    }

    const chains = Array.isArray(parsed[0]) ? parsed : [parsed];
    return chains.map((chain) => validateChainNodes(chain));
}

function normalizeContext(context) {
    if (Array.isArray(context)) {
        return {
            knownProxies: new Set(context),
            rawProxies: new Set(context),
            groupMembersMap: new Map()
        };
    }
    const proxyNames = context?.proxyNames || [];
    const rawProxyNames = context?.rawProxyNames || proxyNames;
    const rawGroupMap = context?.groupMembersMap instanceof Map
        ? context.groupMembersMap
        : new Map(Object.entries(context?.groupMembersMap || {}));

    return {
        knownProxies: new Set(proxyNames),
        rawProxies: new Set(rawProxyNames),
        groupMembersMap: rawGroupMap
    };
}

function expandGroupToLeafProxies(groupName, groupMembersMap, knownProxies, visited = new Set()) {
    if (visited.has(groupName)) return [];
    visited.add(groupName);
    const members = groupMembersMap.get(groupName) || [];
    const leaves = [];
    for (const member of members) {
        if (knownProxies.has(member)) {
            leaves.push(member);
        } else if (groupMembersMap.has(member)) {
            leaves.push(...expandGroupToLeafProxies(member, groupMembersMap, knownProxies, visited));
        }
    }
    return [...new Set(leaves)];
}

function detectCombinedCycles(edges, groupMembersMap, knownProxies) {
    const allNodes = new Set([
        ...edges.keys(),
        ...edges.values(),
        ...groupMembersMap.keys()
    ]);

    const visiting = new Set();
    const visited = new Set();
    const stack = [];

    const visit = (node) => {
        if (visiting.has(node)) {
            const startIndex = stack.indexOf(node);
            const cyclePath = [...stack.slice(startIndex), node].join(' -> ');
            throw new Error(`proxy_chain contains a cycle: ${cyclePath}`);
        }
        if (visited.has(node)) return;

        visiting.add(node);
        stack.push(node);

        const nextTargets = [];
        if (edges.has(node)) {
            nextTargets.push(edges.get(node));
        }
        if (groupMembersMap.has(node)) {
            for (const member of groupMembersMap.get(node)) {
                if (knownProxies.has(member) || groupMembersMap.has(member)) {
                    nextTargets.push(member);
                }
            }
        }

        for (const next of nextTargets) {
            visit(next);
        }

        stack.pop();
        visiting.delete(node);
        visited.add(node);
    };

    for (const node of allNodes) {
        visit(node);
    }
}

export function createProxyChainEdges(chains, context = []) {
    const { knownProxies, rawProxies, groupMembersMap } = normalizeContext(context);
    const edges = new Map();

    for (const chain of chains) {
        for (const name of chain) {
            if (isReservedTarget(name)) {
                throw new Error(`proxy_chain cannot reference reserved policy: ${name}`);
            }
            if (!knownProxies.has(name) && !groupMembersMap.has(name)) {
                if (rawProxies.has(name)) {
                    throw new Error(`proxy_chain node is unsupported by target client: ${name}`);
                }
                throw new Error(`proxy_chain references unknown node: ${name}`);
            }
        }

        for (let index = 1; index < chain.length; index += 1) {
            const target = chain[index];
            const upstream = chain[index - 1];

            let targetLeaves;
            if (knownProxies.has(target)) {
                targetLeaves = [target];
            } else {
                // Expanding a group target lets callers route an entire exit group through a single entry node or group.
                targetLeaves = expandGroupToLeafProxies(target, groupMembersMap, knownProxies);
                if (targetLeaves.length === 0) {
                    throw new Error(`proxy_chain target group contains no proxy nodes: ${target}`);
                }
            }

            for (const leaf of targetLeaves) {
                if (leaf === upstream) {
                    throw new Error(`proxy_chain contains a cycle: ${leaf} -> ${upstream}`);
                }
                if (edges.has(leaf) && edges.get(leaf) !== upstream) {
                    throw new Error(`proxy_chain assigns multiple upstream nodes to: ${leaf}`);
                }
                edges.set(leaf, upstream);
            }
        }
    }

    // Check cycles across both detour/dialer edges and group membership edges so a node never dials through a group containing itself.
    detectCombinedCycles(edges, groupMembersMap, knownProxies);
    return edges;
}
