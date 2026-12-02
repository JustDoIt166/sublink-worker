import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { groupProxiesByCountry } from '../utils.js';
import { SURGE_CONFIG, SURGE_SITE_RULE_SET_BASEURL, SURGE_IP_RULE_SET_BASEURL, generateRules, getOutbounds, PREDEFINED_RULE_SETS, DIRECT_DEFAULT_RULES, REJECT_ACTION_RULES } from '../config/index.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { buildSelectorMembers, buildNodeSelectMembers, buildCustomRuleMembers, uniqueNames } from './helpers/groupBuilder.js';
import { applyProxyGroupsPlan } from './helpers/proxyGroups.js';

function parseSurgeGroupEntry(entry) {
    if (entry && typeof entry === 'object') {
        if (!entry.name) return null;
        return {
            name: String(entry.name).trim(),
            type: entry.type === 'url-test' || entry.type === 'fallback' ? entry.type : 'select',
            proxies: Array.isArray(entry.proxies) ? [...entry.proxies] : [],
            ...(entry.url ? { url: entry.url } : {}),
            ...(entry.interval !== undefined ? { interval: Number(entry.interval) } : {}),
            ...(entry.tolerance !== undefined ? { tolerance: Number(entry.tolerance) } : {})
        };
    }
    if (typeof entry !== 'string') return null;
    const match = entry.match(/^(.+?)\s*=\s*([a-zA-Z0-9-]+)(?:,\s*(.*))?$/);
    if (!match) return null;
    const [, rawName, rawType, rest] = match;
    const normalizedType = rawType.toLowerCase();
    const type = normalizedType === 'url-test' || normalizedType === 'fallback' ? normalizedType : 'select';
    const parts = (rest || '').split(',').map((part) => part.trim()).filter(Boolean);
    const proxies = [];
    const extras = {};

    for (const part of parts) {
        const eqIndex = part.indexOf('=');
        if (eqIndex > 0) {
            const key = part.slice(0, eqIndex).trim().toLowerCase();
            const value = part.slice(eqIndex + 1).trim();
            extras[key] = value;
        } else {
            proxies.push(part);
        }
    }

    const result = {
        name: rawName.trim(),
        type,
        proxies
    };
    if (extras.url) result.url = extras.url;
    if (extras.interval && Number.isFinite(Number(extras.interval))) result.interval = Number(extras.interval);
    if (extras.tolerance && Number.isFinite(Number(extras.tolerance))) result.tolerance = Number(extras.tolerance);
    return result;
}

function serializeSurgeGroupEntry(group) {
    if (!group?.name) return null;
    const type = group.type === 'url-test' || group.type === 'fallback' ? group.type : 'select';
    const members = Array.isArray(group.proxies) ? group.proxies : [];
    let line = `${group.name} = ${type}`;
    if (members.length > 0) {
        line += `, ${members.join(', ')}`;
    }
    if (type === 'url-test' || type === 'fallback') {
        line += `, url=${group.url || 'http://www.gstatic.com/generate_204'}`;
        line += `, interval=${group.interval ?? 300}`;
        if (group.tolerance !== undefined) {
            line += `, tolerance=${group.tolerance}`;
        }
    }
    return line;
}

// Surge speaks ws/grpc only; xhttp, h2 and v2ray's legacy http obfuscation have
// no Surge equivalent. Emitting them anyway produced a proxy line that silently
// never connects, so they are commented out like any other unsupported type.
const SURGE_UNSUPPORTED_TRANSPORTS = new Set(['xhttp', 'h2', 'http']);

function isSurgeUnsupportedTransport(transport) {
    return !!transport?.type && SURGE_UNSUPPORTED_TRANSPORTS.has(transport.type);
}

function unsupportedSurgeProxy(proxy, transport) {
    return `# ${proxy.tag} - Unsupported transport for ${proxy.type}: ${transport.type}`;
}

// Share-link parsers store the WebSocket Host as `Host`, while Clash YAML
// input uses `host`; read both so Surge never emits `ws-headers=Host:undefined`.
function wsHost(headers) {
    return headers?.Host ?? headers?.host;
}

export class SurgeConfigBuilder extends BaseConfigBuilder {
    constructor(inputString, selectedRules, customRules, baseConfig, lang, userAgent, groupByCountry, includeAutoSelect = true, ruleOrder = []) {
        const resolvedBaseConfig = baseConfig ?? SURGE_CONFIG;
        super(inputString, resolvedBaseConfig, lang, userAgent, groupByCountry, includeAutoSelect);
        this.selectedRules = selectedRules;
        this.customRules = customRules;
        this.ruleOrder = ruleOrder;
        this.subscriptionUrl = null;
        this.countryGroupNames = [];
        this.manualGroupName = null;
    }

    setSubscriptionUrl(url) {
        this.subscriptionUrl = url;
        return this;
    }

    getProxies() {
        return this.config.proxies || [];
    }

    /**
     * Get only valid proxies (filter out comment lines for unsupported types)
     * @returns {string[]} Array of valid proxy strings (excluding comments)
     */
    getValidProxies() {
        return this.getProxies().filter(proxy =>
            typeof proxy === 'string' && !proxy.trimStart().startsWith('#')
        );
    }

    /**
     * Override getProxyList to exclude unsupported proxy comments from groups
     * Fixes issue #299: comment strings were incorrectly added to proxy groups
     */
    getProxyList() {
        return this.getValidProxies().map(proxy => this.getProxyName(proxy));
    }

    getProxyName(proxy) {
        return proxy.split('=')[0].trim();
    }

    applyProxyChain(target, upstream) {
        if (/[\r\n,]/.test(upstream)) {
            throw new Error(`Surge underlying-proxy contains unsupported character: ${upstream}`);
        }
        this.config.proxies = (this.config.proxies || []).map(proxy => {
            if (typeof proxy !== 'string' || proxy.trimStart().startsWith('#') || this.getProxyName(proxy) !== target) {
                return proxy;
            }
            const withoutExisting = proxy.replace(/,\s*underlying-proxy=[^,]*/g, '');
            return `${withoutExisting}, underlying-proxy=${upstream}`;
        });
    }

    getGroupMembersMap() {
        const map = new Map();
        for (const group of this.config['proxy-groups'] || []) {
            const parsed = parseSurgeGroupEntry(group);
            if (parsed?.name) {
                map.set(parsed.name, parsed.proxies);
            }
        }
        return map;
    }

    applyExplicitProxyGroups(userConfig) {
        const systemGroups = (this.config['proxy-groups'] || [])
            .map(parseSurgeGroupEntry)
            .filter(Boolean);

        const plan = applyProxyGroupsPlan({
            systemGroups,
            userConfig,
            availableProxies: this.getProxyList(),
            availableProviders: [],
            translator: this.t,
            allowReject: true,
            directDefaultRules: DIRECT_DEFAULT_RULES,
            rejectActionRules: REJECT_ACTION_RULES
        });

        this.config['proxy-groups'] = plan.groups
            .map(serializeSurgeGroupEntry)
            .filter(Boolean);

        return plan;
    }

    mergeUserProxyGroups(userGroups) {
        if (!Array.isArray(userGroups)) return;
        const existingNames = new Set((this.config['proxy-groups'] || [])
            .map(group => this.getGroupName(group))
            .filter(Boolean));
        const validRefs = new Set(['DIRECT', 'REJECT', ...this.getProxyList(), ...existingNames]);
        userGroups.forEach(group => {
            if (group?.name) validRefs.add(group.name);
        });
        this.config['proxy-groups'] = this.config['proxy-groups'] || [];

        userGroups.forEach(group => {
            if (!group?.name || existingNames.has(group.name)) return;
            const members = Array.isArray(group.proxies)
                ? group.proxies.filter(member => validRefs.has(member))
                : [];
            if (members.length === 0) return;
            const line = serializeSurgeGroupEntry({ ...group, proxies: members });
            if (line) {
                this.config['proxy-groups'].push(line);
                existingNames.add(group.name);
            }
        });
    }

    convertProxy(proxy) {
        let surgeProxy;
        switch (proxy.type) {
            case 'shadowsocks':
                surgeProxy = `${proxy.tag} = ss, ${proxy.server}, ${proxy.server_port}, encrypt-method=${proxy.method}, password=${proxy.password}`;
                break;
            case 'vmess':
                surgeProxy = `${proxy.tag} = vmess, ${proxy.server}, ${proxy.server_port}, username=${proxy.uuid}`;
                if (proxy.alter_id == 0) {
                    surgeProxy += ', vmess-aead=true';
                }
                if (proxy.tls?.enabled) {
                    surgeProxy += ', tls=true';
                    if (proxy.tls.server_name) {
                        surgeProxy += `, sni=${proxy.tls.server_name}`;
                    }
                    if (proxy.tls.insecure) {
                        surgeProxy += ', skip-cert-verify=true';
                    }
                    if (proxy.tls.alpn) {
                        surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                    }
                }
                if (proxy.transport?.type === 'ws') {
                    surgeProxy += `, ws=true, ws-path=${proxy.transport.path}`;
                    const host = wsHost(proxy.transport.headers);
                    if (host) surgeProxy += `, ws-headers=Host:${host}`;
                } else if (proxy.transport?.type === 'grpc') {
                    surgeProxy += `, grpc-service-name=${proxy.transport.service_name}`;
                } else if (isSurgeUnsupportedTransport(proxy.transport)) {
                    surgeProxy = unsupportedSurgeProxy(proxy, proxy.transport);
                }
                break;
            case 'vless': {
                // Surge added VLESS (incl. XHTTP/REALITY) in 2026-11; share-link
                // parameter names map to the policy fields per manual.nssurge.com.
                const parts = [`${proxy.tag} = vless`, proxy.server, proxy.server_port, `username=${proxy.uuid}`];
                if (proxy.flow) parts.push(`flow=${proxy.flow}`);
                if (proxy.encryption) parts.push(`encryption=${proxy.encryption}`);
                if (proxy.tls?.enabled) {
                    if (!proxy.tls.reality?.enabled) parts.push('tls=true');
                    if (proxy.tls.server_name) parts.push(`sni=${proxy.tls.server_name}`);
                    if (proxy.tls.alpn?.length) parts.push(`alpn=${proxy.tls.alpn.join(',')}`);
                    if (proxy.tls.insecure && !proxy.tls.reality?.enabled) parts.push('skip-cert-verify=true');
                    if (proxy.tls.reality?.enabled) {
                        if (proxy.tls.reality.public_key) parts.push(`reality-public-key=${proxy.tls.reality.public_key}`);
                        if (proxy.tls.reality.short_id) parts.push(`reality-short-id=${proxy.tls.reality.short_id}`);
                    }
                    if (proxy.tls.utls?.fingerprint) parts.push(`client-fingerprint=${proxy.tls.utls.fingerprint}`);
                }
                const transport = proxy.transport;
                if (transport?.type === 'ws') {
                    parts.push('ws=true', `ws-path=${transport.path}`);
                    const host = wsHost(transport.headers) ?? transport.host;
                    if (host) parts.push(`ws-headers=Host:${host}`);
                } else if (transport?.type === 'xhttp') {
                    parts.push('xhttp=true', `xhttp-path=${transport.path}`);
                    const host = transport.host ?? wsHost(transport.headers);
                    if (host) parts.push(`xhttp-host=${host}`);
                    if (transport.mode) parts.push(`xhttp-mode=${transport.mode}`);
                } else if (transport?.type === 'grpc') {
                    parts.push('grpc=true');
                    if (transport.service_name) parts.push(`grpc-service-name=${transport.service_name}`);
                } else if (transport?.type === 'httpupgrade') {
                    parts.push('ws=true', 'ws-http-upgrade=true', `ws-path=${transport.path}`);
                    const host = transport.host ?? wsHost(transport.headers);
                    if (host) parts.push(`ws-headers=Host:${host}`);
                } else if (isSurgeUnsupportedTransport(transport)) {
                    surgeProxy = unsupportedSurgeProxy(proxy, transport);
                    break;
                }
                surgeProxy = parts.join(', ');
                break;
            }
            case 'trojan':
                surgeProxy = `${proxy.tag} = trojan, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                if (proxy.transport?.type === 'ws') {
                    surgeProxy += `, ws=true, ws-path=${proxy.transport.path}`;
                    const host = wsHost(proxy.transport.headers);
                    if (host) surgeProxy += `, ws-headers=Host:${host}`;
                } else if (proxy.transport?.type === 'grpc') {
                    surgeProxy += `, grpc-service-name=${proxy.transport.service_name}`;
                } else if (isSurgeUnsupportedTransport(proxy.transport)) {
                    surgeProxy = unsupportedSurgeProxy(proxy, proxy.transport);
                }
                break;
            case 'hysteria2':
                surgeProxy = `${proxy.tag} = hysteria2, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                break;
            case 'tuic':
                surgeProxy = `${proxy.tag} = tuic, ${proxy.server}, ${proxy.server_port}, password=${proxy.password}, uuid=${proxy.uuid}`;
                if (proxy.tls?.server_name) {
                    surgeProxy += `, sni=${proxy.tls.server_name}`;
                }
                if (proxy.tls?.alpn) {
                    surgeProxy += `, alpn=${proxy.tls.alpn.join(',')}`;
                }
                if (proxy.tls?.insecure) {
                    surgeProxy += ', skip-cert-verify=true';
                }
                if (proxy.congestion_control) {
                    surgeProxy += `, congestion-controller=${proxy.congestion_control}`;
                }
                if (proxy.udp_relay_mode) {
                    surgeProxy += `, udp-relay-mode=${proxy.udp_relay_mode}`;
                }
                break;
            default:
                surgeProxy = `# ${proxy.tag} - Unsupported proxy type: ${proxy.type}`;
        }
        return surgeProxy;
    }

    addProxyToConfig(proxy) {
        this.config.proxies = this.config.proxies || [];
        addProxyWithDedup(this.config.proxies, proxy, {
            getName: (item) => this.getProxyName(item),
            setName: (value, name) => {
                const equalsPos = typeof value === 'string' ? value.indexOf('=') : -1;
                if (equalsPos > 0) {
                    return `${name}${value.substring(equalsPos)}`;
                }
                return value;
            },
            isSame: (existing, incoming) => {
                if (typeof existing !== 'string' || typeof incoming !== 'string') return false;
                const existingSuffix = existing.substring(existing.indexOf('='));
                const incomingSuffix = incoming.substring(incoming.indexOf('='));
                return existingSuffix === incomingSuffix;
            }
        });
    }

    hasProxyGroup(name) {
        const target = typeof name === 'string' ? name.trim() : name;
        if (!target) return false;
        return (this.config['proxy-groups'] || []).some(group => {
            // Handle both Surge string format and Clash object format
            let existing;
            if (typeof group === 'string') {
                existing = this.getProxyName(group)?.trim();
            } else if (group && typeof group === 'object') {
                existing = (group.name || '').trim();
            }
            return existing === target;
        });
    }

    /**
     * Get group name from either string or object format
     * @param {string|object} group - Surge string or Clash object format group
     * @returns {string|undefined}
     */
    getGroupName(group) {
        if (typeof group === 'string') {
            return this.getProxyName(group);
        } else if (group && typeof group === 'object') {
            return group.name;
        }
        return undefined;
    }

    /**
     * Convert Clash object-format proxy-group to Surge string format
     * @param {object} group - Clash format group {name, type, proxies, url?, interval?}
     * @returns {string} - Surge format string like "Name = type, proxy1, proxy2, url=..., interval=..."
     */
    convertObjectGroupToSurgeString(group) {
        if (!group || !group.name || !group.type) {
            return null;
        }

        const name = group.name;
        const type = group.type === 'url-test' ? 'url-test' : 'select';
        const proxies = Array.isArray(group.proxies) ? group.proxies : [];

        let result = `${name} = ${type}`;
        if (proxies.length > 0) {
            result += `, ${proxies.join(', ')}`;
        }

        // Add url-test specific fields
        if (type === 'url-test') {
            if (group.url) {
                result += `, url=${group.url}`;
            } else {
                result += ', url=http://www.gstatic.com/generate_204';
            }
            if (group.interval) {
                result += `, interval=${group.interval}`;
            } else {
                result += ', interval=300';
            }
        }

        return result;
    }

    createProxyGroup(name, type, options = [], extraConfig = '') {
        const sanitized = this.sanitizeOptions(options);
        const optionsPart = sanitized.length > 0 ? `, ${sanitized.join(', ')}` : '';
        return `${name} = ${type}${optionsPart}${extraConfig}`;
    }

    sanitizeOptions(options = []) {
        return uniqueNames(options);
    }

    buildNodeSelectOptions(proxyList = []) {
        return buildNodeSelectMembers({
            proxyList,
            translator: this.t,
            groupByCountry: false,
            manualGroupName: this.manualGroupName,
            countryGroupNames: this.countryGroupNames,
            includeAutoSelect: this.includeAutoSelect
        });
    }

    buildAggregatedOptions(proxyList = []) {
        return buildSelectorMembers({
            proxyList,
            translator: this.t,
            groupByCountry: this.groupByCountry,
            manualGroupName: this.manualGroupName,
            countryGroupNames: this.countryGroupNames,
            includeAutoSelect: this.includeAutoSelect
        });
    }

    addAutoSelectGroup(proxyList) {
        if (!this.includeAutoSelect) return;
        this.config['proxy-groups'] = this.config['proxy-groups'] || [];
        const name = this.t('outboundNames.Auto Select');
        if (this.hasProxyGroup(name)) return;
        this.config['proxy-groups'].push(
            this.createProxyGroup(
                name,
                'url-test',
                this.sanitizeOptions(proxyList),
                ', url=http://www.gstatic.com/generate_204, interval=300'
            )
        );
    }

    addNodeSelectGroup(proxyList) {
        const options = this.buildNodeSelectOptions(proxyList);
        if (this.hasProxyGroup(this.t('outboundNames.Node Select'))) return;
        this.config['proxy-groups'].push(
            this.createProxyGroup(this.t('outboundNames.Node Select'), 'select', options)
        );
    }

    addOutboundGroups(outbounds, proxyList) {
        outbounds.forEach(outbound => {
            if (outbound !== this.t('outboundNames.Node Select')) {
                let options = this.buildAggregatedOptions(proxyList);
                const name = this.t(`outboundNames.${outbound}`);
                if (this.hasProxyGroup(name)) {
                    return;
                }
                // For rules that should default to DIRECT, move DIRECT to the front
                if (DIRECT_DEFAULT_RULES.has(outbound)) {
                    options = ['DIRECT', ...options.filter(p => p !== 'DIRECT')];
                }
                this.config['proxy-groups'].push(
                    this.createProxyGroup(name, 'select', options)
                );
            }
        });
    }

    addCustomRuleGroups(proxyList) {
        if (Array.isArray(this.customRules)) {
            this.customRules.forEach(rule => {
                if (this.hasProxyGroup(rule.name)) return;
                const options = buildCustomRuleMembers({
                    proxyList,
                    translator: this.t,
                    manualGroupName: this.manualGroupName,
                    includeAutoSelect: this.includeAutoSelect
                });
                this.config['proxy-groups'].push(
                    this.createProxyGroup(rule.name, 'select', options)
                );
            });
        }
    }

    addFallBackGroup(proxyList) {
        const options = this.buildAggregatedOptions(proxyList);
        if (this.hasProxyGroup(this.t('outboundNames.Fall Back'))) return;
        this.config['proxy-groups'].push(
            this.createProxyGroup(this.t('outboundNames.Fall Back'), 'select', options)
        );
    }

    addCountryGroups() {
        const proxies = this.getValidProxies();
        const countryGroups = groupProxiesByCountry(proxies, {
            getName: proxy => this.getProxyName(proxy)
        });

        const existing = new Set((this.config['proxy-groups'] || [])
            .map(g => this.getGroupName(g)?.trim())
            .filter(Boolean));

        const manualProxyNames = proxies.map(p => this.getProxyName(p)).filter(Boolean);
        const manualGroupName = manualProxyNames.length > 0 ? this.t('outboundNames.Manual Switch') : null;
        if (manualGroupName) {
            const manualNorm = manualGroupName.trim();
            if (!existing.has(manualNorm)) {
                this.config['proxy-groups'].push(
                    this.createProxyGroup(manualGroupName, 'select', this.sanitizeOptions(manualProxyNames))
                );
                existing.add(manualNorm);
            }
        }

        const countryGroupNames = [];
        const countries = Object.keys(countryGroups).sort((a, b) => a.localeCompare(b));

        countries.forEach(country => {
            const { emoji, name, proxies } = countryGroups[country];
            const groupName = `${emoji} ${name}`;
            countryGroupNames.push(groupName);
            if (!existing.has(groupName.trim())) {
                this.config['proxy-groups'].push(
                    this.createProxyGroup(groupName, 'url-test', proxies, ', url=https://www.gstatic.com/generate_204, interval=300')
                );
                existing.add(groupName.trim());
            }
        });

        const nodeSelectGroupIndex = this.config['proxy-groups'].findIndex(g => this.getGroupName(g) === this.t('outboundNames.Node Select'));
        if (nodeSelectGroupIndex > -1) {
            const newOptions = buildNodeSelectMembers({
                proxyList: [],
                translator: this.t,
                groupByCountry: true,
                manualGroupName,
                countryGroupNames,
                includeAutoSelect: this.includeAutoSelect
            });
            const newGroup = this.createProxyGroup(this.t('outboundNames.Node Select'), 'select', newOptions);
            this.config['proxy-groups'][nodeSelectGroupIndex] = newGroup;
        }
        this.countryGroupNames = countryGroupNames;
        this.manualGroupName = manualGroupName;
    }

    formatConfig() {
        const rules = generateRules(this.selectedRules, this.customRules, this.ruleOrder);
        let finalConfig = [];

        if (this.subscriptionUrl) {
            finalConfig.push(`#!MANAGED-CONFIG ${this.subscriptionUrl} interval=43200 strict=false`);
            finalConfig.push('');  // 添加一个空行
        }

        finalConfig.push('[General]');
        if (this.config.general) {
            Object.entries(this.config.general).forEach(([key, value]) => {
                finalConfig.push(`${key} = ${value}`);
            });
        }

        if (this.config.replica) {
            finalConfig.push('\n[Replica]');
            Object.entries(this.config.replica).forEach(([key, value]) => {
                finalConfig.push(`${key} = ${value}`);
            });
        }

        finalConfig.push('\n[Proxy]');
        finalConfig.push('DIRECT = direct');
        if (this.config.proxies) {
            finalConfig.push(...this.config.proxies);
        }

        finalConfig.push('\n[Proxy Group]');
        if (this.config['proxy-groups']) {
            // Convert object-format groups to Surge string format
            const groupStrings = this.config['proxy-groups'].map(group => {
                if (typeof group === 'string') {
                    return group;
                } else if (group && typeof group === 'object') {
                    return this.convertObjectGroupToSurgeString(group);
                }
                return null;
            }).filter(g => g != null);
            finalConfig.push(...groupStrings);
        }

        finalConfig.push('\n[Rule]');

        // Rule-Set & Domain Rules & IP Rules:  To reduce DNS leaks and unnecessary DNS queries,
        // domain & non-IP rules must precede IP rules

        rules.forEach(rule => {
            const target = this.resolveOutboundTarget(rule.outbound);
            if (Array.isArray(rule.src_ip_cidr) && rule.src_ip_cidr.length > 0) rule.src_ip_cidr.forEach(cidr => {
                const value = typeof cidr === 'string' ? cidr.trim() : cidr;
                if (!value) return;

                const safeValue = typeof value === 'string' ? value.replace(/[\r\n]+/g, '').trim() : value;
                if (!safeValue) return;

                // Surge supports SRC-IP (single IP). Best-effort: downgrade /32 CIDR to SRC-IP.
                if (typeof safeValue === 'string' && safeValue.endsWith('/32')) {
                    finalConfig.push(`SRC-IP,${safeValue.slice(0, -3)},${target}`);
                } else if (typeof safeValue === 'string' && !safeValue.includes('/')) {
                    finalConfig.push(`SRC-IP,${safeValue},${target}`);
                } else if (typeof safeValue === 'string' && safeValue.includes('/')) {
                    finalConfig.push(`# SRC-IP-CIDR not supported by Surge, skipped: ${safeValue}`);
                }
            });
            if (rule.domain_suffix) rule.domain_suffix.forEach(suffix => {
                finalConfig.push(`DOMAIN-SUFFIX,${suffix},${target}`);
            });
            if (rule.domain_keyword) rule.domain_keyword.forEach(keyword => {
                finalConfig.push(`DOMAIN-KEYWORD,${keyword},${target}`);
            });
            (rule.site_rules || []).filter(site => site).forEach(site => {
                finalConfig.push(`RULE-SET,${SURGE_SITE_RULE_SET_BASEURL}${site}.conf,${target}`);
            });
            (rule.ip_rules || []).filter(ip => ip).forEach(ip => {
                finalConfig.push(`RULE-SET,${SURGE_IP_RULE_SET_BASEURL}${ip}.txt,${target}`);
            });
            if (rule.ip_cidr) rule.ip_cidr.forEach(cidr => {
                finalConfig.push(`IP-CIDR,${cidr},${target},no-resolve`);
            });
        });

        finalConfig.push('FINAL,' + this.resolveFallbackTarget());

        return finalConfig.join('\n');
    }

    getCurrentUrl() {
        try {
            if (typeof self !== 'undefined' && self.location) {
                return self.location.href;
            }
            return null;
        } catch (error) {
            console.error('Error getting current URL:', error);
            return null;
        }
    }
}
