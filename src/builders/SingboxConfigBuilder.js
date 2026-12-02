
import { SING_BOX_CONFIG, generateRuleSets, generateRules, getOutbounds, PREDEFINED_RULE_SETS, DIRECT_DEFAULT_RULES, REJECT_ACTION_RULES } from '../config/index.js';
import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { deepCopy, groupProxiesByCountry } from '../utils.js';
import { addProxyWithDedup } from './helpers/proxyHelpers.js';
import { buildSelectorMembers as buildSelectorMemberList, buildNodeSelectMembers, buildCustomRuleMembers, uniqueNames } from './helpers/groupBuilder.js';
import { normalizeGroupName } from './helpers/groupNameUtils.js';
import { applyProxyGroupsPlan } from './helpers/proxyGroups.js';

function parseSingboxDurationSeconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string') return undefined;
    const match = value.trim().match(/^(\d+)(s|m|h)?$/i);
    if (!match) return undefined;
    const amount = parseInt(match[1], 10);
    const unit = (match[2] || 's').toLowerCase();
    if (unit === 'h') return amount * 3600;
    if (unit === 'm') return amount * 60;
    return amount;
}

const ANYTLS_OPTION_KEYS = {
    'idle-session-check-interval': 'idle_session_check_interval',
    'idle-session-timeout': 'idle_session_timeout',
    'min-idle-session': 'min_idle_session'
};

// sing-box bundles only these SIP003 plugins, keyed by the IR's Clash names.
const SINGBOX_SS_PLUGINS = {
    obfs: { name: 'obfs-local', keys: { mode: 'obfs', host: 'obfs-host' } },
    'v2ray-plugin': { name: 'v2ray-plugin', keys: {} }
};

// SIP003 reserves these as separators inside the options string.
const escapeSip003 = (value) => String(value).replace(/[\\=;]/g, '\\$&');

// sing-box reads plugin options as a SIP003 string ("obfs=http;obfs-host=a.com")
// where a bare key is a flag, and fails the whole config on an object. Returns
// null when sing-box lacks the plugin, so only that node is dropped.
function toSingboxPlugin(plugin, opts) {
    const spec = SINGBOX_SS_PLUGINS[plugin];
    if (!spec) return null;
    const pluginOpts = Object.entries(opts ?? {}).flatMap(([key, value]) => {
        const name = spec.keys[key] ?? key;
        if (value === true) return [name];
        // sing-box enables `tls` by mere presence, but reads `mux` as a
        // count whose absence means 1, so false needs a different spelling.
        if (value === false) return name === 'mux' ? ['mux=0'] : [];
        if (value == null || typeof value === 'object') return [];
        return [`${name}=${escapeSip003(value)}`];
    }).join(';');
    return { plugin: spec.name, ...(pluginOpts ? { plugin_opts: pluginOpts } : {}) };
}
function isDirectDnsServer(server, outbounds = []) {
    if (!server?.tag || server.type === 'fakeip') return false;
    if (!server.detour) return true;

    // A detour is proxy-independent only when its actual target is direct.
    const target = outbounds.find(outbound => outbound?.tag === server.detour);
    return target?.type === 'direct' && !target.detour;
}

export class SingboxConfigBuilder extends BaseConfigBuilder {
    constructor(inputString, selectedRules, customRules, baseConfig, lang, userAgent, groupByCountry = false, enableClashUI = false, externalController, externalUiDownloadUrl, includeAutoSelect = true, ruleOrder = []) {
        const resolvedBaseConfig = baseConfig ?? SING_BOX_CONFIG;
        super(inputString, resolvedBaseConfig, lang, userAgent, groupByCountry, includeAutoSelect);

        this.selectedRules = selectedRules;
        this.customRules = customRules;
        this.ruleOrder = ruleOrder;
        this.countryGroupNames = [];
        this.manualGroupName = null;
        this.enableClashUI = enableClashUI;
        this.externalController = externalController;
        this.externalUiDownloadUrl = externalUiDownloadUrl;

        if (this.config?.dns?.servers?.length > 0) {
            this.config.dns.servers[0].detour = this.t('outboundNames.Node Select');
        }
    }

    /**
     * Check if subscription format is compatible for use as Sing-Box outbound_provider
     * @param {'clash'|'singbox'|'unknown'} format - Detected subscription format
     * @returns {boolean} - True if format is Sing-Box JSON
     */
    isCompatibleProviderFormat(format) {
        return format === 'singbox';
    }

    /**
     * Generate outbound_providers configuration from collected URLs
     * @returns {object[]} - Array of outbound provider objects
     */
    generateOutboundProviders() {
        const existingTags = this.getExistingProviderTags();
        return this.getAutoProviderDescriptors(existingTags).map(({ name, url }) => ({
            tag: name,
            type: 'http',
            download_url: url,
            path: `./providers/${name}.json`,
            download_interval: '24h',
            health_check: {
                enabled: true,
                url: 'https://www.gstatic.com/generate_204',
                interval: '5m'
            }
        }));
    }

    /**
     * Get list of provider tags
     * @returns {string[]} - Array of provider tags
     */
    getProviderTags() {
        return this.getAutoProviderDescriptors(this.getExistingProviderTags()).map(provider => provider.name);
    }

    getExistingProviderTags() {
        return Array.isArray(this.config.outbound_providers)
            ? this.config.outbound_providers.map(p => p?.tag).filter(Boolean)
            : [];
    }

    /**
     * Get all provider tags (user-defined + auto-generated)
     * @returns {string[]} - Array of provider tags
     */
    getAllProviderTags() {
        const existingTags = this.getExistingProviderTags();
        const autoTags = this.getProviderTags();
        return [...new Set([...existingTags, ...autoTags])];
    }

    getProxies() {
        return this.config.outbounds.filter(outbound => outbound?.server != undefined);
    }

    getProxyName(proxy) {
        return proxy.tag;
    }

    applyProxyChain(target, upstream) {
        const outbound = (this.config.outbounds || []).find(item => item?.tag === target && item?.server !== undefined);
        if (outbound) outbound.detour = upstream;
    }

    getGroupMembersMap() {
        const map = new Map();
        for (const outbound of this.config.outbounds || []) {
            if ((outbound?.type === 'selector' || outbound?.type === 'urltest') && outbound.tag) {
                map.set(outbound.tag, Array.isArray(outbound.outbounds) ? [...outbound.outbounds] : []);
            }
        }
        return map;
    }

    applyExplicitProxyGroups(userConfig) {
        const existingOutbounds = this.config.outbounds || [];
        const systemGroups = [];
        const nonGroupOutbounds = [];

        for (const outbound of existingOutbounds) {
            if (outbound?.type === 'selector' || outbound?.type === 'urltest') {
                const entry = {
                    name: outbound.tag,
                    type: outbound.type === 'urltest' ? 'url-test' : 'select',
                    proxies: Array.isArray(outbound.outbounds) ? [...outbound.outbounds] : []
                };
                if (Array.isArray(outbound.providers) && outbound.providers.length > 0) {
                    entry.use = [...outbound.providers];
                }
                if (outbound.url) entry.url = outbound.url;
                const intervalSeconds = parseSingboxDurationSeconds(outbound.interval);
                if (intervalSeconds !== undefined) entry.interval = intervalSeconds;
                if (outbound.tolerance !== undefined) entry.tolerance = outbound.tolerance;
                systemGroups.push(entry);
            } else {
                nonGroupOutbounds.push(outbound);
            }
        }

        const plan = applyProxyGroupsPlan({
            systemGroups,
            userConfig,
            availableProxies: this.getProxyList(),
            availableProviders: this.getAllProviderTags(),
            translator: this.t,
            allowReject: false,
            directDefaultRules: DIRECT_DEFAULT_RULES,
            rejectActionRules: REJECT_ACTION_RULES
        });

        const groupOutbounds = plan.groups.map((group) => {
            // Sing-Box does not support a dedicated fallback outbound type; map it to urltest.
            const sbType = group.type === 'select' ? 'selector' : 'urltest';
            const outbound = {
                type: sbType,
                tag: group.name,
                outbounds: group.proxies
            };
            if (Array.isArray(group.use) && group.use.length > 0) {
                outbound.providers = group.use;
            }
            if (sbType === 'urltest') {
                if (group.url) outbound.url = group.url;
                if (group.interval !== undefined) outbound.interval = `${group.interval}s`;
                if (group.tolerance !== undefined) outbound.tolerance = group.tolerance;
            }
            return outbound;
        });

        this.config.outbounds = [...groupOutbounds, ...nonGroupOutbounds];

        if (this.config?.dns?.servers?.length > 0) {
            const dnsServer = this.config.dns.servers[0];
            if (plan.defaultNodeSelectTarget && plan.defaultNodeSelectTarget !== 'DIRECT') {
                dnsServer.detour = plan.defaultNodeSelectTarget;
            } else {
                delete dnsServer.detour;
            }
        }

        return plan;
    }

    convertProxy(proxy) {
        // sing-box has no VLESS encryption option and the server rejects clients
        // without it, so emitting the node would only add a dead outbound.
        if (proxy.type === 'vless' && proxy.encryption) return null;

        // Create a shallow copy to avoid mutating the original
        const sanitized = { ...proxy };

        // URI and Clash inputs use Mihomo's kebab-case names, while sing-box
        // rejects those keys and requires its native snake_case options.
        if (sanitized.type === 'anytls') {
            Object.entries(ANYTLS_OPTION_KEYS).forEach(([sourceKey, targetKey]) => {
                if (sanitized[sourceKey] !== undefined && sanitized[targetKey] === undefined) {
                    sanitized[targetKey] = sanitized[sourceKey];
                }
                delete sanitized[sourceKey];
            });
            // sing-box types the two idle intervals as Duration strings ("30s"),
            // while share links and Mihomo carry plain seconds
            ['idle_session_check_interval', 'idle_session_timeout'].forEach((key) => {
                if (typeof sanitized[key] === 'number') {
                    sanitized[key] = `${sanitized[key]}s`;
                }
            });
        }

        // Strip Clash-only / mis-typed fields that conflict with sing-box semantics.
        // `udp` is Clash-only. Top-level `network` in sing-box is a TCP/UDP allowlist
        // (NetworkList in option/types.go); a stray "tcp" silently disables UDP for
        // every group that selects this node — including DNS hijack and fakeip.
        delete sanitized.udp;
        delete sanitized.network;

        if (sanitized.plugin) {
            const plugin = toSingboxPlugin(sanitized.plugin, sanitized.plugin_opts);
            if (!plugin) return null;
            delete sanitized.plugin_opts;
            Object.assign(sanitized, plugin);
        }


        // This Mihomo-only Reality option is not part of the sing-box TLS schema.
        if (sanitized.tls?.reality?.support_x25519mlkem768 !== undefined) {
            sanitized.tls = { ...sanitized.tls, reality: { ...sanitized.tls.reality } };
            delete sanitized.tls.reality.support_x25519mlkem768;
        }

        // Remove 'alpn' from root level - it should only exist inside 'tls' object for sing-box
        // For protocols like vless/vmess, alpn belongs inside the tls configuration
        if (sanitized.alpn && sanitized.tls) {
            // Move alpn into tls if tls exists and doesn't have alpn
            if (!sanitized.tls.alpn) {
                sanitized.tls = { ...sanitized.tls, alpn: sanitized.alpn };
            }
            delete sanitized.alpn;
        } else if (sanitized.alpn && !sanitized.tls) {
            // No TLS, remove alpn entirely
            delete sanitized.alpn;
        }

        // Remove packet_encoding for now - it's version-specific in sing-box
        // xudp is default in newer versions
        delete sanitized.packet_encoding;

// sing-box has no xhttp transport (only http/ws/quic/grpc/httpupgrade), and its
        // `http` transport is v2ray's obfuscation - a different wire format. Emitting the
        // degraded node produced a proxy that dials fine and then never carries traffic,
        // so drop it instead of shipping a node that cannot work.
        if (sanitized.transport?.type === "xhttp") {
            return null;
        }

        // Extract early data from WS transport path (?ed=NUMBER → max_early_data + early_data_header_name)
        if (sanitized.transport?.type === 'ws' && sanitized.transport?.path) {
            const qIndex = sanitized.transport.path.indexOf('?');
            if (qIndex >= 0) {
                const sp = new URLSearchParams(sanitized.transport.path.slice(qIndex + 1));
                const ed = sp.get('ed');
                if (ed) {
                    const n = parseInt(ed, 10);
                    if (!isNaN(n) && n > 0) {
                        sp.delete('ed');
                        const rest = sp.toString();
                        sanitized.transport = {
                            ...sanitized.transport,
                            path: rest
                                ? `${sanitized.transport.path.slice(0, qIndex)}?${rest}`
                                : sanitized.transport.path.slice(0, qIndex),
                            max_early_data: n,
                            early_data_header_name: 'Sec-WebSocket-Protocol',
                        };
                    }
                }
            }
        }

        if (sanitized.type === 'hysteria2') {
            // sing-box names port-hopping/bandwidth fields differently from the
            // share-link shape, and rejects unknown fields outright
            if (sanitized.ports) {
                const ranges = String(sanitized.ports).split(',')
                    .map(range => range.trim().replace('-', ':'))
                    .filter(Boolean);
                if (ranges.length > 0) {
                    sanitized.server_ports = ranges;
                }
                delete sanitized.ports;
            }
            if (typeof sanitized.hop_interval === 'number') {
                sanitized.hop_interval = `${sanitized.hop_interval}s`;
            }
            if (sanitized.up !== undefined) {
                sanitized.up_mbps = sanitized.up;
                delete sanitized.up;
            }
            if (sanitized.down !== undefined) {
                sanitized.down_mbps = sanitized.down;
                delete sanitized.down;
            }
            delete sanitized.auth;
            delete sanitized.recv_window_conn;
            delete sanitized.fast_open;
        }

        return sanitized;
    }

    addProxyToConfig(proxy) {
        this.config.outbounds = this.config.outbounds || [];
        addProxyWithDedup(this.config.outbounds, proxy, {
            getName: (item) => item?.tag,
            setName: (item, name) => {
                if (item) item.tag = name;
            },
            isSame: (existing = {}, incoming = {}) => {
                const { tag: _incomingTag, ...restIncoming } = incoming;
                const { tag: _existingTag, ...restExisting } = existing;
                return JSON.stringify(restIncoming) === JSON.stringify(restExisting);
            }
        });
    }

    hasOutboundTag(tag) {
        const target = normalizeGroupName(tag);
        return (this.config.outbounds || []).some(outbound => normalizeGroupName(outbound?.tag) === target);
    }

    hasAutoSelectCandidates(proxyList = this.getProxyList()) {
        return (Array.isArray(proxyList) && proxyList.length > 0) || this.getAllProviderTags().length > 0;
    }

    addAutoSelectGroup(proxyList) {
        if (!this.includeAutoSelect) return;
        this.config.outbounds = this.config.outbounds || [];
        const tag = this.t('outboundNames.Auto Select');
        if (this.hasOutboundTag(tag)) return;
        const providerTags = this.getAllProviderTags();
        const autoSelectMembers = deepCopy(uniqueNames(proxyList));
        if (autoSelectMembers.length === 0 && providerTags.length === 0) return;

        const group = {
            type: "urltest",
            tag,
            outbounds: autoSelectMembers
        };

        // Add 'providers' field if we have outbound_providers
        if (providerTags.length > 0) {
            group.providers = providerTags;
        }

        this.config.outbounds.unshift(group);
    }

    addNodeSelectGroup(proxyList) {
        this.config.outbounds = this.config.outbounds || [];
        const tag = this.t('outboundNames.Node Select');
        if (this.hasOutboundTag(tag)) return;
        const includeAutoSelect = this.includeAutoSelect && this.hasAutoSelectCandidates(proxyList);
        const members = buildNodeSelectMembers({
            proxyList,
            translator: this.t,
            groupByCountry: this.groupByCountry,
            manualGroupName: this.manualGroupName,
            countryGroupNames: this.countryGroupNames,
            includeAutoSelect,
            includeReject: false
        });

        const group = {
            type: "selector",
            tag,
            outbounds: members
        };

        // Add 'providers' field if we have outbound_providers
        const providerTags = this.getAllProviderTags();
        if (providerTags.length > 0) {
            group.providers = providerTags;
        }

        this.config.outbounds.unshift(group);
    }

    buildSelectorMembers(proxyList = []) {
        return buildSelectorMemberList({
            proxyList,
            translator: this.t,
            groupByCountry: this.groupByCountry,
            manualGroupName: this.manualGroupName,
            countryGroupNames: this.countryGroupNames,
            includeAutoSelect: this.includeAutoSelect && this.hasAutoSelectCandidates(proxyList),
            includeReject: false
        });
    }

    addOutboundGroups(outbounds, proxyList) {
        outbounds.forEach(outbound => {
            if (outbound !== this.t('outboundNames.Node Select')) {
                if (REJECT_ACTION_RULES.has(outbound)) return;
                let selectorMembers = this.buildSelectorMembers(proxyList);
                const tag = this.t(`outboundNames.${outbound}`);
                if (this.hasOutboundTag(tag)) {
                    return;
                }
                // For rules that should default to DIRECT, move DIRECT to the front
                if (DIRECT_DEFAULT_RULES.has(outbound)) {
                    selectorMembers = ['DIRECT', ...selectorMembers.filter(p => p !== 'DIRECT')];
                }
                this.config.outbounds.push({
                    type: "selector",
                    tag,
                    outbounds: selectorMembers
                });
            }
        });
    }

    addCustomRuleGroups(proxyList) {
        if (Array.isArray(this.customRules)) {
            this.customRules.forEach(rule => {
                const includeAutoSelect = this.includeAutoSelect && this.hasAutoSelectCandidates(proxyList);
                const selectorMembers = buildCustomRuleMembers({
                    proxyList,
                    translator: this.t,
                    manualGroupName: this.manualGroupName,
                    includeAutoSelect,
                    includeReject: false
                });
                if (this.hasOutboundTag(rule.name)) return;
                this.config.outbounds.push({
                    type: "selector",
                    tag: rule.name,
                    outbounds: selectorMembers
                });
            });
        }
    }

    addFallBackGroup(proxyList) {
        const selectorMembers = this.buildSelectorMembers(proxyList);
        if (this.hasOutboundTag(this.t('outboundNames.Fall Back'))) return;
        this.config.outbounds.push({
            type: "selector",
            tag: this.t('outboundNames.Fall Back'),
            outbounds: selectorMembers
        });
    }

    addCountryGroups() {
        const proxies = this.getProxies();
        const countryGroups = groupProxiesByCountry(proxies, {
            getName: proxy => this.getProxyName(proxy)
        });

        const existingTags = new Set((this.config.outbounds || []).map(o => normalizeGroupName(o?.tag)).filter(Boolean));

        const manualProxyNames = proxies.map(p => p?.tag).filter(Boolean);
        const manualGroupName = manualProxyNames.length > 0 ? this.t('outboundNames.Manual Switch') : null;
        if (manualGroupName) {
            const manualNorm = normalizeGroupName(manualGroupName);
            if (!existingTags.has(manualNorm)) {
                this.config.outbounds.push({
                    type: 'selector',
                    tag: manualGroupName,
                    outbounds: manualProxyNames
                });
                existingTags.add(manualNorm);
            }
        }

        const countries = Object.keys(countryGroups).sort((a, b) => a.localeCompare(b));
        const countryGroupNames = [];
        const includeAutoSelect = this.includeAutoSelect && this.hasAutoSelectCandidates();

        countries.forEach(country => {
            const { emoji, name, proxies: countryProxies } = countryGroups[country];
            if (!countryProxies || countryProxies.length === 0) {
                return;
            }
            const groupName = `${emoji} ${name}`;
            const norm = normalizeGroupName(groupName);
            if (!existingTags.has(norm)) {
                this.config.outbounds.push({
                    tag: groupName,
                    type: 'urltest',
                    outbounds: countryProxies
                });
                existingTags.add(norm);
            }
            countryGroupNames.push(groupName);
        });

        const nodeSelectTag = this.t('outboundNames.Node Select');
        const nodeSelectGroup = this.config.outbounds.find(o => normalizeGroupName(o?.tag) === normalizeGroupName(nodeSelectTag));
        if (nodeSelectGroup && Array.isArray(nodeSelectGroup.outbounds)) {
            const rebuilt = buildNodeSelectMembers({
                proxyList: [],
                translator: this.t,
                groupByCountry: true,
                manualGroupName,
                countryGroupNames,
                includeAutoSelect,
                includeReject: false
            });
            nodeSelectGroup.outbounds = rebuilt;
        }

        this.countryGroupNames = countryGroupNames;
        this.manualGroupName = manualGroupName;
    }

    /**
     * Merge user-defined proxy groups (selector/urltest outbounds) with system-generated ones
     * Handles same-tag groups by merging outbounds/providers fields
     * @param {Array} userGroups - User-defined proxy groups from input config (converted to Clash format)
     */
    mergeUserProxyGroups(userGroups) {
        if (!Array.isArray(userGroups)) return;

        const proxyList = this.getProxyList();
        const validProxyTags = new Set(proxyList);
        const allProviderTags = new Set(this.getAllProviderTags());

        // Build valid reference set (proxy tags, group tags, special names)
        const groupTags = new Set(
            (this.config.outbounds || [])
                .filter(o => o.type === 'selector' || o.type === 'urltest')
                .map(o => normalizeGroupName(o?.tag))
                .filter(Boolean)
        );
        const validRefs = new Set(['DIRECT', 'direct']);
        proxyList.forEach(n => validRefs.add(n));
        groupTags.forEach(n => validRefs.add(n));

        userGroups.forEach(userGroup => {
            if (!userGroup?.name) return;

            // Find existing outbound by normalized tag/name
            const existingIndex = (this.config.outbounds || []).findIndex(o =>
                normalizeGroupName(o?.tag) === normalizeGroupName(userGroup.name)
            );

            if (existingIndex >= 0) {
                // Merge with existing system group
                const existing = this.config.outbounds[existingIndex];

                // Merge 'providers' field (Sing-Box uses 'providers' not 'use')
                if (Array.isArray(userGroup.use) && userGroup.use.length > 0) {
                    const validUserProviders = userGroup.use.filter(p => allProviderTags.has(p));
                    existing.providers = [...new Set([
                        ...(existing.providers || []),
                        ...validUserProviders
                    ])];
                }

                // Merge 'outbounds' field (equivalent to Clash 'proxies')
                if (Array.isArray(userGroup.proxies) && userGroup.proxies.length > 0) {
                    const validUserOutbounds = userGroup.proxies.filter(p => validRefs.has(p));
                    existing.outbounds = [...new Set([
                        ...(existing.outbounds || []),
                        ...validUserOutbounds
                    ])];
                }

                // Preserve user's custom settings
                if (userGroup.url) existing.url = userGroup.url;
                if (typeof userGroup.interval === 'number') {
                    existing.interval = `${userGroup.interval}s`;
                }
            } else {
                // New user-defined group - convert from Clash format and add
                const newOutbound = {
                    type: userGroup.type === 'url-test' ? 'urltest' : 'selector',
                    tag: userGroup.name
                };

                // Validate outbounds references
                if (Array.isArray(userGroup.proxies)) {
                    newOutbound.outbounds = userGroup.proxies.filter(p => validRefs.has(p));
                }

                // Validate providers references
                if (Array.isArray(userGroup.use)) {
                    const validProviders = userGroup.use.filter(p => allProviderTags.has(p));
                    if (validProviders.length > 0) {
                        newOutbound.providers = validProviders;
                    }
                }

                // Only add if has valid outbounds or providers
                if ((newOutbound.outbounds?.length > 0) || (newOutbound.providers?.length > 0)) {
                    this.config.outbounds.push(newOutbound);
                }
            }
        });
    }

    /**
     * Validate outbounds before final output
     * Ensures urltest groups have outbounds, fills empty ones with all proxy tags
     */
    validateOutbounds() {
        const proxyList = this.getProxyList();
        const providerTags = this.getAllProviderTags();
        const invalidTags = new Set();

        (this.config.outbounds || []).forEach(outbound => {
            // For urltest groups, ensure they have outbounds or providers
            if (outbound.type === 'urltest' &&
                (!outbound.outbounds || outbound.outbounds.length === 0) &&
                (!outbound.providers || outbound.providers.length === 0)) {
                // Fill with all available proxy tags
                outbound.outbounds = [...proxyList];
                // Also use all providers if available
                if (providerTags.length > 0) {
                    outbound.providers = [...providerTags];
                }
                if ((!outbound.outbounds || outbound.outbounds.length === 0) &&
                    (!outbound.providers || outbound.providers.length === 0)) {
                    invalidTags.add(normalizeGroupName(outbound.tag));
                }
            }
        });

        if (invalidTags.size > 0) {
            this.config.outbounds = (this.config.outbounds || [])
                .filter(outbound => !invalidTags.has(normalizeGroupName(outbound?.tag)))
                .map(outbound => {
                    if (Array.isArray(outbound.outbounds)) {
                        outbound.outbounds = outbound.outbounds.filter(tag => !invalidTags.has(normalizeGroupName(tag)));
                    }
                    return outbound;
                });
        }
    }

    sanitizeLegacySpecialOutbounds() {
        const legacyTags = new Set(
            (this.config.outbounds || [])
                .filter(outbound => outbound?.type === 'block' || outbound?.type === 'dns')
                .map(outbound => normalizeGroupName(outbound?.tag))
                .filter(Boolean)
        );
        legacyTags.add(normalizeGroupName('REJECT'));

        this.config.outbounds = (this.config.outbounds || [])
            .filter(outbound => !legacyTags.has(normalizeGroupName(outbound?.tag)))
            .map(outbound => {
                if (Array.isArray(outbound.outbounds)) {
                    outbound.outbounds = outbound.outbounds.filter(tag => !legacyTags.has(normalizeGroupName(tag)));
                }
                return outbound;
            })
            .filter(outbound => {
                if (outbound?.type !== 'selector' && outbound?.type !== 'urltest') return true;
                return outbound.outbounds?.length > 0 || outbound.providers?.length > 0;
            });
    }

    buildRouteTarget(rule) {
        if (REJECT_ACTION_RULES.has(rule?.outbound) || rule?.outbound === 'REJECT') {
            const translated = this.t(`outboundNames.${rule.outbound}`);
            if (this.groupPlan && this.groupPlan.groupMembersMap.has(translated)) {
                return { outbound: translated };
            }
            return { action: 'reject' };
        }
        return { outbound: this.resolveOutboundTarget(rule.outbound) };
    }

    /**
     * Pin remote rule-set downloads to DIRECT so fetching never depends on a
     * proxy that may not be up yet. download_detour is accepted by every
     * sing-box this fork targets (1.12-1.15) and only removed in 1.16, so a
     * single unconditional path beats a version tier we no longer keep.
     */
    configureRuleSetDownload() {
        (this.config.route.rule_set || []).forEach(ruleSet => {
            if (ruleSet?.type === 'remote' && !ruleSet.download_detour) {
                ruleSet.download_detour = 'DIRECT';
            }
        });
    }

    formatConfig() {
        const rules = generateRules(this.selectedRules, this.customRules, this.ruleOrder);
        const { site_rule_sets, ip_rule_sets } = generateRuleSets(this.selectedRules, this.customRules);

        // A subscription-supplied route may drop these fields entirely.
        this.config.route ??= {};
        this.config.route.rules ??= [];

        // Resolving a node's own hostname through a detour that points at that
        // node never terminates, so bootstrap must stay on a direct resolver
        // even after a subscription route override drops the default.
        if (!this.config.route.default_domain_resolver) {
            const bootstrapResolver = (this.config.dns?.servers || []).find(server =>
                server?.tag === 'dns_resolver' && isDirectDnsServer(server, this.config.outbounds)
            );
            if (bootstrapResolver) {
                this.config.route.default_domain_resolver = bootstrapResolver.tag;
            }
        }

        this.config.route.rule_set = [...site_rule_sets, ...ip_rule_sets];
        this.configureRuleSetDownload();

        // Add outbound_providers if we have any
        if (this.providerUrls.length > 0) {
            const existingProviders = Array.isArray(this.config.outbound_providers) ? this.config.outbound_providers : [];
            const newProviders = this.generateOutboundProviders();
            this.config.outbound_providers = [...existingProviders, ...newProviders];
        }

        // Validate outbounds: fill empty urltest groups with all proxies
        this.validateOutbounds();
        this.sanitizeLegacySpecialOutbounds();

        const attachProtocolIfNeeded = (entry, rule) => {
            if (Array.isArray(rule?.protocol) && rule.protocol.length > 0) {
                entry.protocol = rule.protocol;
            }
            return entry;
        };

        const hasMatchValues = (value) => {
            if (Array.isArray(value)) return value.length > 0;
            if (typeof value === 'string') return value.trim() !== '';
            return false;
        };

        rules.forEach(rule => {
            if (Array.isArray(rule.src_ip_cidr) && rule.src_ip_cidr.length > 0) {
                this.config.route.rules.push(attachProtocolIfNeeded({
                    source_ip_cidr: rule.src_ip_cidr,
                    ...this.buildRouteTarget(rule)
                }, rule));
            }

            if (hasMatchValues(rule.domain_suffix) || hasMatchValues(rule.domain_keyword)) {
                const entry = { ...this.buildRouteTarget(rule) };
                if (hasMatchValues(rule.domain_suffix)) entry.domain_suffix = rule.domain_suffix;
                if (hasMatchValues(rule.domain_keyword)) entry.domain_keyword = rule.domain_keyword;
                this.config.route.rules.push(attachProtocolIfNeeded(entry, rule));
            }

            const siteRules = (rule.site_rules || []).filter(site => site);
            if (siteRules.length > 0) {
                this.config.route.rules.push(attachProtocolIfNeeded({
                    rule_set: siteRules,
                    ...this.buildRouteTarget(rule)
                }, rule));
            }

            const ipRules = (rule.ip_rules || [])
                .map(ip => ip.trim())
                .filter(ip => ip !== '')
                .map(ip => `${ip}-ip`);
            if (ipRules.length > 0) {
                this.config.route.rules.push(attachProtocolIfNeeded({
                    rule_set: ipRules,
                    ...this.buildRouteTarget(rule)
                }, rule));
            }

            if (hasMatchValues(rule.ip_cidr)) {
                this.config.route.rules.push(attachProtocolIfNeeded({
                    ip_cidr: rule.ip_cidr,
                    ...this.buildRouteTarget(rule)
                }, rule));
            }
        });

        // Match DNS inbound directly so DNS hijack does not depend on sniffing.
        // This prevents DNS traffic from looping through selectors/global mode.
        this.config.route.rules.unshift(
            { inbound: 'dns-in', action: 'hijack-dns' },
            { action: 'sniff' },
            { clash_mode: 'direct', outbound: 'DIRECT' },
            { clash_mode: 'global', outbound: this.resolveNodeSelectTarget() }
        );

        this.config.route.auto_detect_interface = true;
        this.config.route.final = this.resolveFallbackTarget();
        // 如果启用了 Clash UI，添加配置
        // 如果启用 Clash UI 或传入了自定义参数，添加/覆盖 Clash API 配置
        if (this.enableClashUI || this.externalController || this.externalUiDownloadUrl) {
            const defaultExternalController = "0.0.0.0:9090";
            const defaultExternalUiDownloadUrl = "https://gh-proxy.org/https://github.com/Zephyruso/zashboard/archive/refs/heads/gh-pages.zip";
            const defaultExternalUi = "./ui";
            const defaultSecret = "";
            const defaultDownloadDetour = "DIRECT";
            const defaultClashMode = "rule";

            this.config.experimental = this.config.experimental || {};
            const existingClashApi = this.config.experimental.clash_api || {};

            const externalController = this.externalController || existingClashApi.external_controller || defaultExternalController;
            const externalUiDownloadUrl = this.externalUiDownloadUrl || existingClashApi.external_ui_download_url || defaultExternalUiDownloadUrl;
            const externalUi = existingClashApi.external_ui || defaultExternalUi;
            const secret = existingClashApi.secret ?? defaultSecret;
            const externalUiDownloadDetour = existingClashApi.external_ui_download_detour || defaultDownloadDetour;
            const clashMode = existingClashApi.default_mode || defaultClashMode;

            this.config.experimental.clash_api = {
                ...existingClashApi,
                external_controller: externalController,
                external_ui: externalUi,
                external_ui_download_url: externalUiDownloadUrl,
                external_ui_download_detour: externalUiDownloadDetour,
                secret,
                default_mode: clashMode
            };
        }
        return this.config;
    }
}
