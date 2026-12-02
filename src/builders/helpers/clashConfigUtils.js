export function emitClashRules(rules = [], translator, resolveTarget) {
    if (!translator && !resolveTarget) {
        throw new Error('emitClashRules requires a translator function');
    }
    const targetResolver = typeof resolveTarget === 'function'
        ? resolveTarget
        : (outboundName) => translator('outboundNames.' + outboundName);
    const results = [];

    rules.forEach(rule => {
        const outbound = targetResolver(rule.outbound);
        (rule.src_ip_cidr || []).forEach(cidr => {
            if (cidr) results.push(`SRC-IP-CIDR,${cidr},${outbound}`);
        });
        (rule.domain_suffix || []).forEach(suffix => {
            if (suffix) results.push(`DOMAIN-SUFFIX,${suffix},${outbound}`);
        });
        (rule.domain_keyword || []).forEach(keyword => {
            if (keyword) results.push(`DOMAIN-KEYWORD,${keyword},${outbound}`);
        });
        (rule.site_rules || []).forEach(site => {
            if (site) results.push(`RULE-SET,${site},${outbound}`);
        });
        (rule.ip_rules || []).forEach(ip => {
            if (ip) results.push(`RULE-SET,${ip}-ip,${outbound}`);
        });
        (rule.ip_cidr || []).forEach(cidr => {
            if (cidr) results.push(`IP-CIDR,${cidr},${outbound},no-resolve`);
        });
    });

    return results;
}

const normalize = (s) => typeof s === 'string' ? s.trim() : s;

export function sanitizeClashProxyGroups(config) {
    const groups = config['proxy-groups'] || [];
    if (!Array.isArray(groups) || groups.length === 0) {
        return;
    }
    const proxyNames = new Set((config.proxies || []).map(p => normalize(p?.name)).filter(Boolean));
    const groupNames = new Set(groups.map(g => normalize(g?.name)).filter(Boolean));
    const validNames = new Set(['DIRECT', 'REJECT'].map(normalize));
    proxyNames.forEach(n => validNames.add(n));
    groupNames.forEach(n => validNames.add(n));

    config['proxy-groups'] = groups.map(group => {
        if (!group || !Array.isArray(group.proxies)) return group;
        const normalizedProxies = group.proxies
            .map(x => typeof x === 'string' ? x.trim() : x)
            .filter(x => typeof x === 'string');
        const seen = new Set();
        const deduped = normalizedProxies.filter(value => {
            if (seen.has(value)) return false;
            seen.add(value);
            return true;
        });

        // If group uses providers, we cannot validate provider node names at build time.
        // Skip filtering to avoid incorrectly removing valid provider nodes.
        if (Array.isArray(group.use) && group.use.length > 0) {
            return { ...group, proxies: deduped };
        }

        const filtered = deduped.filter(x => validNames.has(normalize(x)));
        return { ...group, proxies: filtered };
    });
}
