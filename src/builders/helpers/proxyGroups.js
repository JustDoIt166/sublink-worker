import { normalizeGroupName } from './groupNameUtils.js';
import { deepCopy } from '../../utils.js';

const VALID_GROUP_TYPES = new Set(['select', 'url-test', 'fallback']);
const VALID_MODES = new Set(['merge', 'replace']);
const MAX_REGEX_LENGTH = 500;
const RESERVED_POLICY_NAMES = new Set(['DIRECT', 'REJECT']);

function normalizeType(type) {
    if (type == null || type === '') return 'select';
    const raw = String(type).trim().toLowerCase();
    if (raw === 'urltest') return 'url-test';
    if (!VALID_GROUP_TYPES.has(raw)) {
        throw new Error(`proxy_groups contains unsupported group type: ${type}`);
    }
    return raw;
}

function normalizeStringList(value, fieldName) {
    if (value == null) return [];
    if (!Array.isArray(value)) {
        throw new Error(`proxy_groups.${fieldName} must be an array of strings`);
    }
    const result = [];
    for (const item of value) {
        if (typeof item !== 'string') {
            throw new Error(`proxy_groups.${fieldName} must contain only strings`);
        }
        const trimmed = item.trim();
        if (trimmed) result.push(trimmed);
    }
    return result;
}

export function compileSafeRegex(pattern, fieldName) {
    if (pattern == null || pattern === '') return null;
    if (typeof pattern !== 'string') {
        throw new Error(`proxy_groups ${fieldName} must be a string`);
    }
    const trimmed = pattern.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_REGEX_LENGTH) {
        throw new Error(`proxy_groups ${fieldName} exceeds maximum length (${MAX_REGEX_LENGTH})`);
    }
    try {
        return new RegExp(trimmed, 'i');
    } catch (error) {
        throw new Error(`proxy_groups has invalid regex in ${fieldName}: ${error.message}`);
    }
}

function normalizePositiveNumber(value, fieldName, { allowZero = false } = {}) {
    if (value == null || value === '') return undefined;
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || (allowZero ? num < 0 : num <= 0)) {
        throw new Error(`proxy_groups.${fieldName} must be a ${allowZero ? 'non-negative' : 'positive'} number`);
    }
    return Math.round(num);
}

function parseSingleGroup(rawGroup) {
    if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) {
        throw new Error('each entry in proxy_groups must be an object');
    }
    const name = typeof rawGroup.name === 'string' ? rawGroup.name.trim() : '';
    if (!name) {
        throw new Error('proxy_groups contains a group without a name');
    }
    if (RESERVED_POLICY_NAMES.has(name.toUpperCase())) {
        throw new Error(`proxy_groups cannot use reserved policy name: ${name}`);
    }

    const type = normalizeType(rawGroup.type);
    const proxies = rawGroup.proxies != null
        ? normalizeStringList(rawGroup.proxies, `groups[${name}].proxies`)
        : [];
    const use = rawGroup.use != null
        ? normalizeStringList(rawGroup.use, `groups[${name}].use`)
        : [];
    const filter = rawGroup.filter != null ? String(rawGroup.filter).trim() : '';
    const exclude = rawGroup.exclude != null ? String(rawGroup.exclude).trim() : '';

    // Validate regex patterns up front so malformed queries fail fast with 400.
    compileSafeRegex(filter, `groups[${name}].filter`);
    compileSafeRegex(exclude, `groups[${name}].exclude`);

    const spec = {
        name,
        type,
        proxies,
        use,
        includeAll: rawGroup.includeAll === true,
        ...(filter ? { filter } : {}),
        ...(exclude ? { exclude } : {}),
        ...(typeof rawGroup.url === 'string' && rawGroup.url.trim() ? { url: rawGroup.url.trim() } : {}),
        ...(rawGroup.interval != null && rawGroup.interval !== ''
            ? { interval: normalizePositiveNumber(rawGroup.interval, `groups[${name}].interval`) }
            : {}),
        ...(rawGroup.tolerance != null && rawGroup.tolerance !== ''
            ? { tolerance: normalizePositiveNumber(rawGroup.tolerance, `groups[${name}].tolerance`, { allowZero: true }) }
            : {}),
        ...(typeof rawGroup.lazy === 'boolean' ? { lazy: rawGroup.lazy } : {})
    };
    return spec;
}

export function parseProxyGroupsConfig(raw) {
    if (raw == null || raw === '') return null;
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            throw new Error('proxy_groups must be valid JSON');
        }
    }

    let mode = 'merge';
    let rawGroups = [];
    let disabled = [];
    let order = [];
    let defaultGroup;

    if (Array.isArray(parsed)) {
        rawGroups = parsed;
    } else if (parsed && typeof parsed === 'object') {
        if (parsed.mode != null && parsed.mode !== '') {
            const candidateMode = String(parsed.mode).trim().toLowerCase();
            if (!VALID_MODES.has(candidateMode)) {
                throw new Error(`proxy_groups.mode must be "merge" or "replace", got: ${parsed.mode}`);
            }
            mode = candidateMode;
        }
        if (parsed.groups != null) {
            if (!Array.isArray(parsed.groups)) {
                throw new Error('proxy_groups.groups must be an array');
            }
            rawGroups = parsed.groups;
        }
        disabled = normalizeStringList(parsed.disabled, 'disabled');
        order = normalizeStringList(parsed.order, 'order');
        if (parsed.defaultGroup != null && parsed.defaultGroup !== '') {
            if (typeof parsed.defaultGroup !== 'string' || !parsed.defaultGroup.trim()) {
                throw new Error('proxy_groups.defaultGroup must be a non-empty string');
            }
            defaultGroup = parsed.defaultGroup.trim();
        }
    } else {
        throw new Error('proxy_groups must be a JSON array or object');
    }

    const groups = rawGroups.map(parseSingleGroup);
    const seenNames = new Set();
    for (const group of groups) {
        const norm = normalizeGroupName(group.name);
        if (seenNames.has(norm)) {
            throw new Error(`proxy_groups contains duplicate group name: ${group.name}`);
        }
        seenNames.add(norm);
    }

    if (mode === 'replace' && groups.length === 0) {
        throw new Error('proxy_groups with mode "replace" requires at least one group');
    }

    return {
        mode,
        groups,
        disabled,
        order,
        defaultGroup
    };
}

function translateSystemKey(key, translator) {
    if (typeof translator !== 'function' || !key) return null;
    const lookupKey = `outboundNames.${key}`;
    const translated = translator(lookupKey);
    return translated && translated !== lookupKey ? translated : null;
}

export function resolveGroupAlias(name, systemNameByNorm, translator) {
    if (typeof name !== 'string') return '';
    const trimmed = name.trim();
    if (!trimmed) return '';
    const directNorm = normalizeGroupName(trimmed);
    if (systemNameByNorm.has(directNorm)) {
        return systemNameByNorm.get(directNorm);
    }
    const translated = translateSystemKey(trimmed, translator);
    if (translated) {
        const translatedNorm = normalizeGroupName(translated);
        if (systemNameByNorm.has(translatedNorm)) {
            return systemNameByNorm.get(translatedNorm);
        }
    }
    return trimmed;
}

function dedupeStrings(items = []) {
    const seen = new Set();
    const result = [];
    for (const item of items) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        result.push(trimmed);
    }
    return result;
}

export function detectGroupCycles(groupMembersMap) {
    const visiting = new Set();
    const visited = new Set();
    const stack = [];

    const visit = (groupName) => {
        if (visiting.has(groupName)) {
            const startIndex = stack.indexOf(groupName);
            const cyclePath = [...stack.slice(startIndex), groupName].join(' -> ');
            throw new Error(`proxy_groups contains a cycle: ${cyclePath}`);
        }
        if (visited.has(groupName)) return;

        visiting.add(groupName);
        stack.push(groupName);
        const members = groupMembersMap.get(groupName) || [];
        for (const member of members) {
            if (groupMembersMap.has(member)) {
                visit(member);
            }
        }
        stack.pop();
        visiting.delete(groupName);
        visited.add(groupName);
    };

    for (const groupName of groupMembersMap.keys()) {
        visit(groupName);
    }
}

function canReachGroup(startGroup, targetGroup, groupMembersMap, seen = new Set()) {
    if (startGroup === targetGroup) return true;
    if (seen.has(startGroup)) return false;
    seen.add(startGroup);
    const members = groupMembersMap.get(startGroup) || [];
    for (const member of members) {
        if (member === targetGroup) return true;
        if (groupMembersMap.has(member) && canReachGroup(member, targetGroup, groupMembersMap, seen)) {
            return true;
        }
    }
    return false;
}

function resolveExplicitMembers(spec, {
    availableProxies,
    availableProxySet,
    groupNameByNorm,
    availableProviderSet,
    translator,
    allowReject
}) {
    const resolved = [];
    const specialAllowed = new Set(['DIRECT', ...(allowReject ? ['REJECT'] : [])]);

    for (const member of spec.proxies || []) {
        const upper = member.toUpperCase();
        if (upper === 'DIRECT' || upper === 'REJECT') {
            if (specialAllowed.has(upper)) resolved.push(upper);
            continue;
        }
        if (availableProxySet.has(member)) {
            resolved.push(member);
            continue;
        }
        const canonicalGroup = resolveGroupAlias(member, groupNameByNorm, translator);
        if (groupNameByNorm.has(normalizeGroupName(canonicalGroup))) {
            resolved.push(groupNameByNorm.get(normalizeGroupName(canonicalGroup)));
        }
    }

    const filterRegex = compileSafeRegex(spec.filter, `groups[${spec.name}].filter`);
    const excludeRegex = compileSafeRegex(spec.exclude, `groups[${spec.name}].exclude`);
    if (spec.includeAll || filterRegex || excludeRegex) {
        const matched = availableProxies.filter((proxyName) => {
            if (filterRegex && !filterRegex.test(proxyName)) return false;
            if (excludeRegex && excludeRegex.test(proxyName)) return false;
            return true;
        });
        resolved.push(...matched);
    }

    const proxies = dedupeStrings(resolved);
    const use = dedupeStrings((spec.use || []).filter((provider) => availableProviderSet.has(provider)));

    if (proxies.length === 0 && use.length === 0) {
        throw new Error(`Invalid proxy group "${spec.name}": no matching proxies or providers`);
    }

    return { proxies, use };
}

function buildInjectedMemberList(existingMembers, customGroupNames, { nodeSelectName, autoSelectName, isNodeSelect }) {
    const toAdd = customGroupNames.filter((name) => !existingMembers.includes(name));
    if (toAdd.length === 0) return existingMembers;

    // Place newly created user groups right after leading control entries (DIRECT / Node Select / Auto Select)
    // so they appear prominently in client selectors without overriding DIRECT-first rules.
    let insertIndex = 0;
    const leadingControlSet = new Set(
        isNodeSelect
            ? [autoSelectName].filter(Boolean)
            : ['DIRECT', nodeSelectName, autoSelectName].filter(Boolean)
    );
    while (insertIndex < existingMembers.length && leadingControlSet.has(existingMembers[insertIndex])) {
        insertIndex += 1;
    }

    return [
        ...existingMembers.slice(0, insertIndex),
        ...toAdd,
        ...existingMembers.slice(insertIndex)
    ];
}

export function applyProxyGroupsPlan({
    systemGroups = [],
    userConfig,
    availableProxies = [],
    availableProviders = [],
    translator,
    allowReject = true,
    directDefaultRules = new Set(),
    rejectActionRules = new Set()
}) {
    const normalizedSystemGroups = deepCopy(systemGroups).filter((group) => group && typeof group.name === 'string' && group.name.trim());
    const systemNameByNorm = new Map();
    for (const group of normalizedSystemGroups) {
        systemNameByNorm.set(normalizeGroupName(group.name), group.name);
    }

    const availableProxySet = new Set(availableProxies);
    const availableProviderSet = new Set(availableProviders);
    const nodeSelectName = translateSystemKey('Node Select', translator) || 'Node Select';
    const autoSelectName = translateSystemKey('Auto Select', translator) || 'Auto Select';
    const fallBackName = translateSystemKey('Fall Back', translator) || 'Fall Back';
    const manualSwitchName = translateSystemKey('Manual Switch', translator) || 'Manual Switch';

    // Map user-declared group names onto matching system names when in merge mode.
    const normalizedUserSpecs = (userConfig.groups || []).map((spec) => {
        const resolvedName = userConfig.mode === 'merge'
            ? resolveGroupAlias(spec.name, systemNameByNorm, translator)
            : spec.name;
        return { ...spec, name: resolvedName };
    });

    // Reject duplicate names that collide after alias resolution (e.g. "Auto Select" + "⚡ 自动选择").
    const userSpecByNorm = new Map();
    for (const spec of normalizedUserSpecs) {
        const norm = normalizeGroupName(spec.name);
        if (userSpecByNorm.has(norm)) {
            throw new Error(`proxy_groups contains duplicate group name: ${spec.name}`);
        }
        userSpecByNorm.set(norm, spec);
    }

    const disabledNorms = new Set();
    if (userConfig.mode === 'merge') {
        for (const rawDisabled of userConfig.disabled || []) {
            const resolved = resolveGroupAlias(rawDisabled, systemNameByNorm, translator);
            const norm = normalizeGroupName(resolved);
            // An explicit group definition overrides disabling the same name.
            if (!userSpecByNorm.has(norm)) {
                disabledNorms.add(norm);
            }
        }
    }

    // Build the preliminary group list so all surviving & newly added groups can reference each other.
    let workingGroups = [];
    const newCustomGroupNames = [];

    if (userConfig.mode === 'replace') {
        workingGroups = normalizedUserSpecs.map((spec) => ({
            name: spec.name,
            type: spec.type,
            proxies: []
        }));
    } else {
        for (const sysGroup of normalizedSystemGroups) {
            const norm = normalizeGroupName(sysGroup.name);
            if (disabledNorms.has(norm)) continue;
            workingGroups.push(sysGroup);
        }
        for (const spec of normalizedUserSpecs) {
            const norm = normalizeGroupName(spec.name);
            if (!systemNameByNorm.has(norm)) {
                workingGroups.push({
                    name: spec.name,
                    type: spec.type,
                    proxies: []
                });
                newCustomGroupNames.push(spec.name);
            }
        }
    }

    const finalGroupNameByNorm = new Map();
    for (const group of workingGroups) {
        finalGroupNameByNorm.set(normalizeGroupName(group.name), group.name);
    }

    // Resolve explicit user groups and strip disabled references from untouched system groups.
    const resolvedGroups = workingGroups.map((group) => {
        const norm = normalizeGroupName(group.name);
        const userSpec = userSpecByNorm.get(norm);
        if (userSpec) {
            const { proxies, use } = resolveExplicitMembers(userSpec, {
                availableProxies,
                availableProxySet,
                groupNameByNorm: finalGroupNameByNorm,
                availableProviderSet,
                translator,
                allowReject
            });
            const nextGroup = {
                name: group.name,
                type: userSpec.type,
                proxies
            };
            if (use.length > 0) nextGroup.use = use;
            if (userSpec.url) nextGroup.url = userSpec.url;
            if (userSpec.interval !== undefined) nextGroup.interval = userSpec.interval;
            if (userSpec.tolerance !== undefined) nextGroup.tolerance = userSpec.tolerance;
            if (userSpec.lazy !== undefined) nextGroup.lazy = userSpec.lazy;
            return nextGroup;
        }

        // Untouched system group: prune members pointing to disabled groups.
        const pruned = dedupeStrings(
            (group.proxies || []).filter((member) => {
                const upper = member.toUpperCase();
                if (upper === 'DIRECT' || upper === 'REJECT') {
                    return upper === 'DIRECT' || allowReject;
                }
                if (availableProxySet.has(member)) return true;
                return finalGroupNameByNorm.has(normalizeGroupName(member));
            })
        );
        return { ...group, proxies: pruned };
    });

    // Build preliminary map to guard against injecting a user group into a system group it already references.
    const preliminaryMap = new Map(resolvedGroups.map((group) => [group.name, group.proxies || []]));

    if (userConfig.mode === 'merge' && newCustomGroupNames.length > 0) {
        for (const group of resolvedGroups) {
            const norm = normalizeGroupName(group.name);
            if (userSpecByNorm.has(norm)) continue;
            if (group.type !== 'select') continue;
            if (norm === normalizeGroupName(manualSwitchName)) continue;

            const safeToInject = newCustomGroupNames.filter(
                (customName) => !canReachGroup(customName, group.name, preliminaryMap)
            );
            if (safeToInject.length === 0) continue;

            group.proxies = buildInjectedMemberList(group.proxies || [], safeToInject, {
                nodeSelectName: finalGroupNameByNorm.get(normalizeGroupName(nodeSelectName)),
                autoSelectName: finalGroupNameByNorm.get(normalizeGroupName(autoSelectName)),
                isNodeSelect: norm === normalizeGroupName(nodeSelectName)
            });
            preliminaryMap.set(group.name, group.proxies);
        }
    }

    // Apply requested ordering while preserving relative order for unspecified groups.
    let orderedGroups = resolvedGroups;
    if (userConfig.order && userConfig.order.length > 0) {
        const orderIndex = new Map();
        userConfig.order.forEach((rawName, idx) => {
            const resolvedName = resolveGroupAlias(rawName, finalGroupNameByNorm, translator);
            const norm = normalizeGroupName(resolvedName);
            if (!orderIndex.has(norm)) orderIndex.set(norm, idx);
        });

        orderedGroups = resolvedGroups
            .map((group, originalIndex) => ({
                group,
                originalIndex,
                rank: orderIndex.has(normalizeGroupName(group.name))
                    ? orderIndex.get(normalizeGroupName(group.name))
                    : Number.MAX_SAFE_INTEGER
            }))
            .sort((a, b) => (a.rank - b.rank) || (a.originalIndex - b.originalIndex))
            .map((entry) => entry.group);
    }

    const groupMembersMap = new Map(orderedGroups.map((group) => [group.name, [...(group.proxies || [])]]));
    detectGroupCycles(groupMembersMap);

    // Resolve defaultGroup for fallback / replace-mode route closure.
    let resolvedDefaultGroup;
    if (userConfig.defaultGroup) {
        if (userConfig.defaultGroup.toUpperCase() === 'DIRECT') {
            resolvedDefaultGroup = 'DIRECT';
        } else {
            const candidate = resolveGroupAlias(userConfig.defaultGroup, finalGroupNameByNorm, translator);
            const norm = normalizeGroupName(candidate);
            if (!finalGroupNameByNorm.has(norm)) {
                throw new Error(`proxy_groups.defaultGroup references unknown group: ${userConfig.defaultGroup}`);
            }
            resolvedDefaultGroup = finalGroupNameByNorm.get(norm);
        }
    } else if (finalGroupNameByNorm.has(normalizeGroupName(nodeSelectName))) {
        resolvedDefaultGroup = finalGroupNameByNorm.get(normalizeGroupName(nodeSelectName));
    } else if (orderedGroups.length > 0) {
        resolvedDefaultGroup = orderedGroups[0].name;
    } else {
        resolvedDefaultGroup = 'DIRECT';
    }

    const resolveExistingGroup = (name) => {
        if (!name) return null;
        const directNorm = normalizeGroupName(name);
        if (finalGroupNameByNorm.has(directNorm)) {
            return finalGroupNameByNorm.get(directNorm);
        }
        const translated = translateSystemKey(name, translator);
        if (translated && finalGroupNameByNorm.has(normalizeGroupName(translated))) {
            return finalGroupNameByNorm.get(normalizeGroupName(translated));
        }
        return null;
    };

    const resolveRouteTarget = (rawOutbound) => {
        if (!rawOutbound) return resolvedDefaultGroup;
        const upper = String(rawOutbound).trim().toUpperCase();
        if (upper === 'DIRECT') return 'DIRECT';
        if (upper === 'REJECT') return allowReject ? 'REJECT' : resolvedDefaultGroup;

        const existing = resolveExistingGroup(rawOutbound);
        if (existing) return existing;

        if (rejectActionRules.has(rawOutbound)) {
            return allowReject ? 'REJECT' : resolvedDefaultGroup;
        }
        if (directDefaultRules.has(rawOutbound)) {
            return 'DIRECT';
        }
        return resolvedDefaultGroup;
    };

    const defaultNodeSelectTarget = resolveExistingGroup(nodeSelectName) || resolvedDefaultGroup;
    const defaultFallbackTarget = resolveExistingGroup(fallBackName) || resolvedDefaultGroup;

    return {
        groups: orderedGroups,
        groupMembersMap,
        defaultGroup: resolvedDefaultGroup,
        defaultNodeSelectTarget,
        defaultFallbackTarget,
        resolveRouteTarget
    };
}
