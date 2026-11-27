/**
 * Rule Generators
 * Functions for generating rules and rule sets
 */

import { UNIFIED_RULES, PREDEFINED_RULE_SETS } from './rules.js';
import { SITE_RULE_SET_BASE_URL, IP_RULE_SET_BASE_URL, CLASH_SITE_RULE_SET_BASE_URL, CLASH_IP_RULE_SET_BASE_URL } from './ruleUrls.js';

function toStringArray(value) {
	if (Array.isArray(value)) {
		return value
			.filter(x => typeof x === 'string').map(x => x.trim())
			.filter(Boolean);
	}
	if (typeof value === 'string') {
		return value.split(',').map(x => x.trim()).filter(Boolean);
	}
	return [];
}

// Rule identifiers are interpolated into rule-set download URLs (e.g. `${BASE}${site}.srs`).
// To prevent SSRF / URL-injection (CWE-918) via user-supplied customRules, restrict
// site/ip identifiers to a conservative charset matching upstream rule-set filenames:
// letters, digits, hyphen, underscore, dot. We also reject `..` sequences and any
// leading dot to prevent path traversal within the base URL path.
const SAFE_RULE_ID_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

function sanitizeRuleIds(values) {
	return toStringArray(values).filter(v => SAFE_RULE_ID_RE.test(v) && !v.includes('..'));
}

// Helper function to get outbounds based on selected rule names
export function getOutbounds(selectedRuleNames) {
	if (selectedRuleNames === 'all') {
		selectedRuleNames = UNIFIED_RULES.map(rule => rule.name);
	}
	if (!selectedRuleNames || !Array.isArray(selectedRuleNames)) {
		return [];
	}
	const rulesByName = new Map(UNIFIED_RULES.map(rule => [rule.name, rule]));
	return selectedRuleNames
		.filter((name, index, names) => names.indexOf(name) === index && rulesByName.has(name))
		.map(name => name);
}

// Helper function to generate rules based on selected rule names
export function generateRules(selectedRules = [], customRules = [], ruleOrder = []) {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	} else if (selectedRules === 'all') {
		selectedRules = UNIFIED_RULES.map(rule => rule.name);
	}

	if (!Array.isArray(selectedRules) || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	const rulesByName = new Map(UNIFIED_RULES.map(rule => [rule.name, rule]));
	const selectedEntries = selectedRules
		.filter((name, index, names) => names.indexOf(name) === index)
		.map(name => rulesByName.get(name))
		.filter(Boolean)
		.map(rule => ({
			site_rules: rule.site_rules,
			ip_rules: rule.ip_rules,
			domain_suffix: rule?.domain_suffix,
			ip_cidr: rule?.ip_cidr,
			outbound: rule.name
		}));

	const customEntries = (Array.isArray(customRules) ? customRules : []).map((rule) => ({
			site_rules: sanitizeRuleIds(rule.site),
			ip_rules: sanitizeRuleIds(rule.ip),
			domain_suffix: toStringArray(rule.domain_suffix),
			domain_keyword: toStringArray(rule.domain_keyword),
			ip_cidr: toStringArray(rule.ip_cidr),
			src_ip_cidr: toStringArray(rule.src_ip_cidr),
			protocol: toStringArray(rule.protocol),
			outbound: rule.name
	}));
	const defaultEntries = [...customEntries, ...selectedEntries];
	if (!Array.isArray(ruleOrder) || ruleOrder.length === 0) return defaultEntries;

	const entriesByToken = new Map();
	customEntries.forEach((entry, index) => entriesByToken.set(`custom:${index}`, entry));
	selectedEntries.forEach(entry => entriesByToken.set(`rule:${entry.outbound}`, entry));
	const ordered = [];
	const used = new Set();
	ruleOrder.forEach(token => {
		const entry = entriesByToken.get(token);
		if (entry && !used.has(entry)) {
			ordered.push(entry);
			used.add(entry);
		}
	});
	defaultEntries.forEach(entry => {
		if (!used.has(entry)) ordered.push(entry);
	});
	return ordered;
}

export function generateRuleSets(selectedRules = [], customRules = []) {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	} else if (selectedRules === 'all') {
		selectedRules = UNIFIED_RULES.map(rule => rule.name);
	}

	if (!Array.isArray(selectedRules) || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	const selectedRulesSet = new Set(selectedRules);

	const siteRuleSets = new Set();
	const ipRuleSets = new Set();

	UNIFIED_RULES.forEach(rule => {
		if (selectedRulesSet.has(rule.name)) {
			rule.site_rules.forEach(siteRule => siteRuleSets.add(siteRule));
			rule.ip_rules.forEach(ipRule => ipRuleSets.add(ipRule));
		}
	});

	// The sing-box DNS rules reference these sets no matter which routing rules
	// the user picked, so they must exist in route.rule_set or the config fails
	// validation with an unknown rule_set tag.
	['geolocation-cn', 'cn', 'geolocation-!cn'].forEach(rule => siteRuleSets.add(rule));

	if (customRules) {
		customRules.forEach(rule => {
			sanitizeRuleIds(rule.site).forEach(site => siteRuleSets.add(site));
			sanitizeRuleIds(rule.ip).forEach(ip => ipRuleSets.add(ip));
		});
	}

	const site_rule_sets = Array.from(siteRuleSets).map(rule => ({
		tag: rule,
		type: 'remote',
		format: 'binary',
		url: `${SITE_RULE_SET_BASE_URL}${rule}.srs`,
	}));

	const ip_rule_sets = Array.from(ipRuleSets).map(rule => ({
		tag: `${rule}-ip`,
		type: 'remote',
		format: 'binary',
		url: `${IP_RULE_SET_BASE_URL}${rule}.srs`,
	}));

	return { site_rule_sets, ip_rule_sets };
}

// Generate rule sets for Clash using .mrs format
export function generateClashRuleSets(selectedRules = [], customRules = [], useMrs = true) {
	if (typeof selectedRules === 'string' && PREDEFINED_RULE_SETS[selectedRules]) {
		selectedRules = PREDEFINED_RULE_SETS[selectedRules];
	} else if (selectedRules === 'all') {
		selectedRules = UNIFIED_RULES.map(rule => rule.name);
	}

	if (!Array.isArray(selectedRules) || selectedRules.length === 0) {
		selectedRules = PREDEFINED_RULE_SETS.minimal;
	}

	// Determine format based on client compatibility
	const format = useMrs ? 'mrs' : 'yaml';
	const ext = useMrs ? '.mrs' : '.yaml';

	const selectedRulesSet = new Set(selectedRules);

	const siteRuleSets = new Set();
	const ipRuleSets = new Set();

	UNIFIED_RULES.forEach(rule => {
		if (selectedRulesSet.has(rule.name)) {
			rule.site_rules.forEach(siteRule => siteRuleSets.add(siteRule));
			rule.ip_rules.forEach(ipRule => ipRuleSets.add(ipRule));
		}
	});

	const site_rule_providers = {};
	const ip_rule_providers = {};

	Array.from(siteRuleSets).forEach(rule => {
		site_rule_providers[rule] = {
			type: 'http',
			format: format,
			behavior: 'domain',
			url: `${CLASH_SITE_RULE_SET_BASE_URL}${rule}${ext}`,
			path: `./ruleset/${rule}${ext}`,
			interval: 86400
		};
	});

	Array.from(ipRuleSets).forEach(rule => {
		ip_rule_providers[`${rule}-ip`] = {
			type: 'http',
			format: format,
			behavior: 'ipcidr',
			url: `${CLASH_IP_RULE_SET_BASE_URL}${rule}${ext}`,
			path: `./ruleset/${rule}-ip${ext}`,
			interval: 86400
		};
	});

	// Add Non-China rule set if not included
	if (!selectedRules.includes('Non-China')) {
		site_rule_providers['geolocation-!cn'] = {
			type: 'http',
			format: format,
			behavior: 'domain',
			url: `${CLASH_SITE_RULE_SET_BASE_URL}geolocation-!cn${ext}`,
			path: `./ruleset/geolocation-!cn${ext}`,
			interval: 86400
		};
	}

	// Add custom rules
	if (customRules) {
		customRules.forEach(rule => {
			sanitizeRuleIds(rule.site).forEach(site => {
				site_rule_providers[site] = {
					type: 'http',
					format: format,
					behavior: 'domain',
					url: `${CLASH_SITE_RULE_SET_BASE_URL}${site}${ext}`,
					path: `./ruleset/${site}${ext}`,
					interval: 86400
				};
			});
			sanitizeRuleIds(rule.ip).forEach(ip => {
				ip_rule_providers[`${ip}-ip`] = {
					type: 'http',
					format: format,
					behavior: 'ipcidr',
					url: `${CLASH_IP_RULE_SET_BASE_URL}${ip}${ext}`,
					path: `./ruleset/${ip}-ip${ext}`,
					interval: 86400
				};
			});
		});
	}

	return { site_rule_providers, ip_rule_providers };
}
