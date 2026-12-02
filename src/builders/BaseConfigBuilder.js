import { ProxyParser } from '../parsers/index.js';
import { createStableProviderName, deepCopy, tryDecodeSubscriptionLines, decodeBase64 } from '../utils.js';
import { createTranslator } from '../i18n/index.js';
import { generateRules, getOutbounds, PREDEFINED_RULE_SETS } from '../config/index.js';
import { parseProxyChains, createProxyChainEdges } from './helpers/proxyChain.js';
import { parseProxyGroupsConfig, resolveGroupAlias } from './helpers/proxyGroups.js';
import { normalizeGroupName } from './helpers/groupNameUtils.js';
import { InvalidPayloadError } from '../services/errors.js';

export class BaseConfigBuilder {
    constructor(inputString, baseConfig, lang, userAgent, groupByCountry = false, includeAutoSelect = true) {
        this.inputString = inputString;
        this.config = deepCopy(baseConfig);
        this.customRules = [];
        this.selectedRules = [];
        this.t = createTranslator(lang);
        this.userAgent = userAgent;
        this.appliedOverrideKeys = new Set();
        this.groupByCountry = groupByCountry;
        this.includeAutoSelect = includeAutoSelect;
        this.providerUrls = [];  // URLs to use as providers (auto-sync)
        this.providerNodeNames = [];  // node names from provider subscriptions, for country enumeration only
        this.autoProviderDescriptors = undefined;
        this.subscriptionUserinfo = undefined;
        this.proxyChainInput = undefined;
        this.proxyChainEdges = new Map();
        this.proxyGroupsInput = undefined;
        this.groupPlan = null;
    }

    setProxyChain(value) {
        this.proxyChainInput = value;
        return this;
    }

    setProxyGroups(value) {
        this.proxyGroupsInput = value;
        return this;
    }

    async build() {
        let explicitGroupsConfig = null;
        let requestedChains = [];
        try {
            explicitGroupsConfig = parseProxyGroupsConfig(this.proxyGroupsInput);
            requestedChains = this.proxyChainInput != null && this.proxyChainInput !== ''
                ? parseProxyChains(this.proxyChainInput)
                : [];
        } catch (error) {
            throw new InvalidPayloadError(error.message);
        }

        const customItems = await this.parseCustomItems();
        const rawProxyNames = customItems.map(item => item?.tag ?? item?.name).filter(Boolean);
        const inheritedChains = customItems
            .filter(item => item?.detour || item?.dialerProxy || item?.underlyingProxy)
            .map(item => [item.detour || item.dialerProxy || item.underlyingProxy, item.tag ?? item.name]);

        this.addCustomItems(customItems);
        this.addSelectors();

        try {
            if (explicitGroupsConfig) {
                this.groupPlan = this.applyExplicitProxyGroups(explicitGroupsConfig);
            }

            const finalProxyNames = this.getProxyList();
            const finalProxySet = new Set(finalProxyNames);
            const groupMembersMap = this.getGroupMembersMap();
            const groupNameByNorm = new Map(
                Array.from(groupMembersMap.keys()).map(name => [normalizeGroupName(name), name])
            );

            // Allow callers to reference system groups by canonical key (e.g. "Auto Select") or localized display name.
            const normalizedRequestedChains = requestedChains.map(chain =>
                chain.map(hop => finalProxySet.has(hop) ? hop : resolveGroupAlias(hop, groupNameByNorm, this.t))
            );

            const requestedTargets = new Set();
            for (const chain of normalizedRequestedChains) {
                for (const hop of chain.slice(1)) {
                    if (finalProxySet.has(hop)) {
                        requestedTargets.add(hop);
                    } else if (groupMembersMap.has(hop)) {
                        const stack = [hop];
                        const seen = new Set();
                        while (stack.length > 0) {
                            const current = stack.pop();
                            if (seen.has(current)) continue;
                            seen.add(current);
                            for (const member of groupMembersMap.get(current) || []) {
                                if (finalProxySet.has(member)) requestedTargets.add(member);
                                else if (groupMembersMap.has(member)) stack.push(member);
                            }
                        }
                    }
                }
            }

            // Drop inherited chains whose target proxy was filtered out by the target client or overridden by explicit proxy_chain.
            const retainedInherited = inheritedChains.filter(chain =>
                finalProxySet.has(chain[1]) && !requestedTargets.has(chain[1])
            );

            this.proxyChainEdges = createProxyChainEdges(
                [...retainedInherited, ...normalizedRequestedChains],
                {
                    proxyNames: finalProxyNames,
                    rawProxyNames,
                    groupMembersMap
                }
            );
            this.applyProxyChains();
        } catch (error) {
            throw new InvalidPayloadError(error.message);
        }

        return this.formatConfig();
    }

    getGroupMembersMap() {
        return new Map();
    }

    applyExplicitProxyGroups() {
        return null;
    }

    resolveOutboundTarget(outboundName) {
        if (this.groupPlan) {
            return this.groupPlan.resolveRouteTarget(outboundName);
        }
        return this.t(`outboundNames.${outboundName}`);
    }

    resolveNodeSelectTarget() {
        if (this.groupPlan) {
            return this.groupPlan.defaultNodeSelectTarget;
        }
        return this.t('outboundNames.Node Select');
    }

    resolveFallbackTarget() {
        if (this.groupPlan) {
            return this.groupPlan.defaultFallbackTarget;
        }
        return this.t('outboundNames.Fall Back');
    }

    applyProxyChains() {
        if (this.proxyChainEdges.size === 0) return;
        for (const [target, upstream] of this.proxyChainEdges) {
            this.applyProxyChain(target, upstream);
        }
    }

    applyProxyChain() {
        throw new Error('applyProxyChain must be implemented in child class');
    }

    async parseCustomItems() {
        const input = this.inputString || '';
        const parsedItems = [];

        // Import the content parser for direct input parsing
        const { parseSubscriptionContent } = await import('../parsers/subscription/subscriptionContentParser.js');

        // Try to parse the entire input as a config format (Sing-Box JSON or Clash YAML)
        const directResult = parseSubscriptionContent(input);
        if (directResult && typeof directResult === 'object' && directResult.type) {
            // It's a parsed config (singboxConfig or yamlConfig)
            if (directResult.config) {
                try {
                    this.applyConfigOverrides(directResult.config);
                } catch (error) {
                    console.warn('Failed to apply config overrides from direct input:', error?.message || error);
                }
            }
            if (Array.isArray(directResult.proxies)) {
                for (const proxy of directResult.proxies) {
                    if (proxy && proxy.tag) {
                        parsedItems.push(proxy);
                    }
                }
                if (parsedItems.length > 0) return parsedItems;
            }
        }

        // If direct parsing didn't work, check for Base64 encoded content
        const isBase64Like = /^[A-Za-z0-9+/=\r\n]+$/.test(input) && input.replace(/[\r\n]/g, '').length % 4 === 0;
        if (isBase64Like) {
            try {
                const sanitized = input.replace(/\s+/g, '');
                const decodedWhole = decodeBase64(sanitized);
                if (typeof decodedWhole === 'string') {
                    const decodedResult = parseSubscriptionContent(decodedWhole);
                    if (decodedResult && typeof decodedResult === 'object' && decodedResult.type) {
                        if (decodedResult.config) {
                            try {
                                this.applyConfigOverrides(decodedResult.config);
                            } catch (error) {
                                console.warn('Failed to apply config overrides from decoded input:', error?.message || error);
                            }
                        }
                        if (Array.isArray(decodedResult.proxies)) {
                            for (const proxy of decodedResult.proxies) {
                                if (proxy && proxy.tag) {
                                    parsedItems.push(proxy);
                                }
                            }
                            if (parsedItems.length > 0) return parsedItems;
                        }
                    }
                }
            } catch (_) { }
        }

        // Otherwise, line-by-line processing (URLs, subscription content, remote lists, etc.)
        const urls = input
            .split('\n')
            .map(line => line.trim())
            .filter(line => line !== '');
        for (const url of urls) {
            let processedUrls;
            try {
                processedUrls = tryDecodeSubscriptionLines(url);
            } catch (error) {
                console.warn(`Skipping invalid subscription line: ${url}`, error);
                continue;
            }
            if (!Array.isArray(processedUrls)) {
                processedUrls = [processedUrls];
            }

            for (const processedUrl of processedUrls) {
                const trimmedUrl = typeof processedUrl === 'string' ? processedUrl.trim() : '';
                if (!trimmedUrl) continue;

                // Check if it's an HTTP(S) URL - may use as provider if format matches
                if (trimmedUrl.startsWith('http://') || trimmedUrl.startsWith('https://')) {
                    const { fetchSubscriptionWithFormat } = await import('../parsers/subscription/httpSubscriptionFetcher.js');

                    try {
                        const fetchResult = await fetchSubscriptionWithFormat(trimmedUrl, this.userAgent);
                        if (fetchResult) {
                            const { content, format, url: originalUrl, subscriptionUserinfo } = fetchResult;

                            if (subscriptionUserinfo && !this.subscriptionUserinfo) {
                                this.subscriptionUserinfo = subscriptionUserinfo;
                            }

                            // If format is compatible with target client, use as provider
                            if (this.isCompatibleProviderFormat(format)) {
                                this.providerUrls.push(originalUrl);
                                // Content is already fetched; keep node names so country
                                // groups can be built over provider members later.
                                await this.collectProviderNodeNames(content);
                                continue;  // Skip parsing, will be used as provider
                            }

                            // Otherwise parse the content as usual
                            const result = parseSubscriptionContent(content);
                            if (result && typeof result === 'object' && (result.type === 'yamlConfig' || result.type === 'singboxConfig' || result.type === 'surgeConfig')) {
                                if (result.config) {
                                    this.applyConfigOverrides(result.config);
                                }
                                if (Array.isArray(result.proxies)) {
                                    result.proxies.forEach(proxy => {
                                        if (proxy && typeof proxy === 'object' && proxy.tag) {
                                            parsedItems.push(proxy);
                                        }
                                    });
                                }
                                continue;
                            }
                            // Handle array of URIs or other formats
                            if (Array.isArray(result)) {
                                for (const item of result) {
                                    if (item && typeof item === 'object' && item.tag) {
                                        parsedItems.push(item);
                                    } else if (typeof item === 'string') {
                                        try {
                                            const subResult = await ProxyParser.parse(item, this.userAgent);
                                            if (subResult) {
                                                parsedItems.push(subResult);
                                            }
                                        } catch (error) {
                                            console.warn(`Skipping invalid nested proxy: ${item}`, error);
                                        }
                                    }
                                }
                            }
                        }
                    } catch (error) {
                        console.error('Error processing HTTP subscription:', error);
                    }
                    continue;
                }

                // Non-HTTP URLs (protocol URIs like ss://, vmess://, etc.)
                try {
                    const result = await ProxyParser.parse(trimmedUrl, this.userAgent);
                    // Handle yamlConfig, singboxConfig, and surgeConfig types (they have the same structure)
                    if (result && typeof result === 'object' && (result.type === 'yamlConfig' || result.type === 'singboxConfig' || result.type === 'surgeConfig')) {
                        if (result.config) {
                            try {
                                this.applyConfigOverrides(result.config);
                            } catch (error) {
                                console.warn('Failed to apply config overrides from parsed input:', error?.message || error);
                            }
                        }
                        if (Array.isArray(result.proxies)) {
                            result.proxies.forEach(proxy => {
                                if (proxy && typeof proxy === 'object' && proxy.tag) {
                                    parsedItems.push(proxy);
                                }
                            });
                        }
                        continue;
                    }
                    if (Array.isArray(result)) {
                        for (const item of result) {
                            if (item && typeof item === 'object' && item.tag) {
                                parsedItems.push(item);
                            } else if (typeof item === 'string') {
                                try {
                                    const subResult = await ProxyParser.parse(item, this.userAgent);
                                    if (subResult) {
                                        parsedItems.push(subResult);
                                    }
                                } catch (error) {
                                    console.warn(`Skipping invalid nested proxy: ${item}`, error);
                                }
                            }
                        }
                    } else if (result) {
                        parsedItems.push(result);
                    }
                } catch (error) {
                    console.warn(`Skipping invalid proxy: ${trimmedUrl}`, error);
                    continue;
                }
            }
        }

        return parsedItems;
    }

    /**
     * Check if subscription format is compatible for use as a provider
     * Override in child classes to enable provider support
     * @param {'clash'|'singbox'|'unknown'} format - Detected subscription format
     * @returns {boolean} - True if format can be used as provider
     */
    isCompatibleProviderFormat(format) {
        return false;  // Default: no provider support
    }

    /**
     * Extract node names from an already-fetched provider subscription.
     * Names are only used to enumerate countries for group filters; the nodes
     * themselves stay remote. Best-effort: provider mode must not fail here.
     */
    async collectProviderNodeNames(content) {
        try {
            const { parseSubscriptionContent } = await import('../parsers/subscription/subscriptionContentParser.js');
            const result = parseSubscriptionContent(content);
            const proxies = Array.isArray(result?.proxies) ? result.proxies : [];
            proxies.forEach(proxy => {
                const name = proxy?.tag ?? proxy?.name;
                if (typeof name === 'string' && name.trim()) {
                    this.providerNodeNames.push(name.trim());
                }
            });
        } catch (_) { }
    }

    getAutoProviderDescriptors(reservedNames = []) {
        if (this.autoProviderDescriptors) {
            return this.autoProviderDescriptors;
        }

        const usedNames = new Set(reservedNames);
        const providerNamesByUrl = new Map();
        const descriptors = [];

        for (const url of this.providerUrls) {
            if (typeof url !== 'string' || url.trim() === '') {
                throw new Error('Provider URL must be a non-empty string');
            }

            const normalizedUrl = url.trim();
            if (providerNamesByUrl.has(normalizedUrl)) {
                continue;
            }

            const baseName = createStableProviderName(normalizedUrl);
            let name = baseName;
            let suffix = 2;

            while (usedNames.has(name)) {
                name = `${baseName}_${suffix}`;
                suffix += 1;
            }

            usedNames.add(name);
            providerNamesByUrl.set(normalizedUrl, name);
            descriptors.push({ name, url: normalizedUrl });
        }

        this.autoProviderDescriptors = descriptors;
        return descriptors;
    }

    applyConfigOverrides(overrides) {
        if (!overrides || typeof overrides !== 'object') {
            return;
        }

        // Block keys that are handled specially:
        // - 'proxies': handled by dedicated parser
        // - 'rules', 'rule-providers': generated by our own logic
        // - 'proxy-groups': stored for later intelligent merge (not direct override)
        const blacklistedKeys = new Set(['proxies', 'rules', 'rule-providers', 'proxy-groups']);

        Object.entries(overrides).forEach(([key, value]) => {
            if (blacklistedKeys.has(key)) {
                return;
            }
            if (value === undefined) {
                delete this.config[key];
                this.appliedOverrideKeys.add(key);
            } else if (key === 'dns' && typeof value === 'object' && !Array.isArray(value)) {
                // Special handling for dns object - merge array fields instead of overwriting
                this.config[key] = this.mergeDnsConfig(this.config[key], value);
                this.appliedOverrideKeys.add(key);
            } else {
                this.config[key] = deepCopy(value);
                this.appliedOverrideKeys.add(key);
            }
        });

        // Store user proxy-groups for later merge (after system groups are created)
        if (Array.isArray(overrides['proxy-groups'])) {
            this.pendingUserProxyGroups = this.pendingUserProxyGroups || [];
            this.pendingUserProxyGroups.push(...overrides['proxy-groups']);
        }
    }

    /**
     * Merge DNS configuration with intelligent array merging
     * Arrays like nameserver, fallback, fake-ip-filter are merged instead of overwritten
     * @param {object} existing - Existing DNS config
     * @param {object} incoming - Incoming DNS config to merge
     * @returns {object} - Merged DNS config
     */
    mergeDnsConfig(existing, incoming) {
        if (!existing || typeof existing !== 'object') {
            return deepCopy(incoming);
        }

        const result = deepCopy(existing);
        // Array fields that should be merged instead of overwritten
        const mergeableArrayKeys = new Set(['nameserver', 'fallback', 'fake-ip-filter']);

        Object.entries(incoming).forEach(([key, value]) => {
            if (mergeableArrayKeys.has(key) && Array.isArray(value)) {
                if (Array.isArray(result[key])) {
                    // Merge arrays and deduplicate
                    result[key] = [...new Set([...result[key], ...value])];
                } else {
                    result[key] = deepCopy(value);
                }
            } else if (key === 'nameserver-policy' && typeof value === 'object' && !Array.isArray(value)) {
                // Merge nameserver-policy object
                result[key] = { ...(result[key] || {}), ...deepCopy(value) };
            } else {
                result[key] = deepCopy(value);
            }
        });

        return result;
    }

    hasConfigOverride(key) {
        return this.appliedOverrideKeys?.has(key);
    }

    getSubscriptionUserinfo() {
        return this.subscriptionUserinfo;
    }

    getOutboundsList() {
        let outbounds;
        if (typeof this.selectedRules === 'string' && PREDEFINED_RULE_SETS[this.selectedRules]) {
            outbounds = getOutbounds(PREDEFINED_RULE_SETS[this.selectedRules]);
        } else if (this.selectedRules && Object.keys(this.selectedRules).length > 0) {
            outbounds = getOutbounds(this.selectedRules);
        } else {
            outbounds = getOutbounds(PREDEFINED_RULE_SETS.minimal);
        }
        return outbounds;
    }

    getProxyList() {
        return this.getProxies().map(proxy => this.getProxyName(proxy));
    }

    getProxies() {
        throw new Error('getProxies must be implemented in child class');
    }

    getProxyName(proxy) {
        throw new Error('getProxyName must be implemented in child class');
    }

    convertProxy(proxy) {
        throw new Error('convertProxy must be implemented in child class');
    }

    addProxyToConfig(proxy) {
        throw new Error('addProxyToConfig must be implemented in child class');
    }

    addAutoSelectGroup(proxyList) {
        throw new Error('addAutoSelectGroup must be implemented in child class');
    }

    addNodeSelectGroup(proxyList) {
        throw new Error('addNodeSelectGroup must be implemented in child class');
    }

    addOutboundGroups(outbounds, proxyList) {
        throw new Error('addOutboundGroups must be implemented in child class');
    }

    addCustomRuleGroups(proxyList) {
        throw new Error('addCustomRuleGroups must be implemented in child class');
    }

    addFallBackGroup(proxyList) {
        throw new Error('addFallBackGroup must be implemented in child class');
    }

    addCountryGroups() {
        throw new Error('addCountryGroups must be implemented in child class');
    }

    addCustomItems(customItems) {
        if (!Array.isArray(customItems) || customItems.length === 0) return;

        const validItems = customItems.filter(item => item != null);
        for (const item of validItems) {
            if (item?.tag) {
                try {
                    const convertedProxy = this.convertProxy(item);
                    if (convertedProxy) {
                        this.addProxyToConfig(convertedProxy);
                    }
                } catch (error) {
                    console.warn(`Skipping invalid custom item: ${item?.tag || '[no tag]'}`, error);
                }
            }
        }
    }

    addSelectors() {
        const outbounds = this.getOutboundsList();
        const proxyList = this.getProxyList();

        this.addAutoSelectGroup(proxyList);
        this.addNodeSelectGroup(proxyList);
        if (this.groupByCountry) {
            this.addCountryGroups();
        }
        this.addOutboundGroups(outbounds, proxyList);
        this.addCustomRuleGroups(proxyList);
        this.addFallBackGroup(proxyList);

        // Merge user-defined proxy-groups after system groups are created
        if (this.pendingUserProxyGroups && this.pendingUserProxyGroups.length > 0) {
            this.mergeUserProxyGroups(this.pendingUserProxyGroups);
        }
    }

    /**
     * Merge user-defined proxy groups with system-generated ones
     * Override in child classes to implement format-specific merge logic
     * @param {Array} userGroups - User-defined proxy groups
     */
    mergeUserProxyGroups(userGroups) {
        // Default: no-op. Child classes implement format-specific merge.
    }

    generateRules() {
        return generateRules(this.selectedRules, this.customRules, this.ruleOrder);
    }

    formatConfig() {
        throw new Error('formatConfig must be implemented in child class');
    }
}
