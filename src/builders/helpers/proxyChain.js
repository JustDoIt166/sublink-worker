function normalizeChainNode(value) {
    return typeof value === 'string' ? value.trim() : '';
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

    if (!Array.isArray(parsed)) throw new Error('proxy_chain must be a comma-separated list or JSON array');
    const chains = parsed.length > 0 && Array.isArray(parsed[0]) ? parsed : [parsed];
    return chains.map((chain) => {
        if (!Array.isArray(chain) || chain.length < 2) {
            throw new Error('each proxy_chain must contain at least two nodes');
        }
        const nodes = chain.map(normalizeChainNode);
        if (nodes.some(node => !node)) throw new Error('proxy_chain contains an empty node');
        if (new Set(nodes).size !== nodes.length) throw new Error('proxy_chain contains duplicate nodes');
        return nodes;
    });
}

export function createProxyChainEdges(chains, proxyNames) {
    const knownNames = new Set(proxyNames);
    const edges = new Map();
    const graph = new Map();

    for (const chain of chains) {
        for (const name of chain) {
            if (!knownNames.has(name)) throw new Error(`proxy_chain references unknown node: ${name}`);
        }
        for (let index = 1; index < chain.length; index += 1) {
            const target = chain[index];
            const upstream = chain[index - 1];
            if (edges.has(target) && edges.get(target) !== upstream) {
                throw new Error(`proxy_chain assigns multiple upstream nodes to: ${target}`);
            }
            edges.set(target, upstream);
            graph.set(target, upstream);
        }
    }

    const visiting = new Set();
    const visited = new Set();
    const visit = (node) => {
        if (visiting.has(node)) throw new Error('proxy_chain contains a cycle');
        if (visited.has(node)) return;
        visiting.add(node);
        const upstream = graph.get(node);
        if (upstream) visit(upstream);
        visiting.delete(node);
        visited.add(node);
    };
    for (const node of graph.keys()) visit(node);
    return edges;
}
