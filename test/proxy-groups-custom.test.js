import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';
import { createApp } from '../src/app/createApp.jsx';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';

const NODES = [
    'ss://YWVzLTI1Ni1nY206cHc=@hk1.example:443#HK-01',
    'ss://YWVzLTI1Ni1nY206cHc=@hk2.example:443#HK-02',
    'ss://YWVzLTI1Ni1nY206cHc=@hk3.example:443#HK-过期',
    'ss://YWVzLTI1Ni1nY206cHc=@jp1.example:443#JP-01',
    'ss://YWVzLTI1Ni1nY206cHc=@us1.example:443#US-01',
    'ss://YWVzLTI1Ni1nY206cHc=@us2.example:443#US-02'
].join('\n');

describe('custom proxy_groups configuration', () => {
    it('replaces members of an existing system group instead of appending', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: 'Node Select', type: 'select', proxies: ['HK-01', 'US-01', 'DIRECT'] }
            ]
        });

        const clash = new ClashConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groupsConfig);
        const clashConfig = yaml.load(await clash.build());
        const clashNodeSelect = clashConfig['proxy-groups'].find(g => g.name === '🚀 节点选择');
        expect(clashNodeSelect.proxies).toEqual(['HK-01', 'US-01', 'DIRECT']);

        const singbox = new SingboxConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groupsConfig);
        await singbox.build();
        const sbNodeSelect = singbox.config.outbounds.find(o => o.tag === '🚀 节点选择');
        expect(sbNodeSelect.outbounds).toEqual(['HK-01', 'US-01', 'DIRECT']);

        const surge = new SurgeConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groupsConfig);
        const surgeText = await surge.build();
        expect(surgeText).toContain('🚀 节点选择 = select, HK-01, US-01, DIRECT');
    });

    it('supports nested references between user groups and exposes new groups to system selectors', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '香港组', type: 'url-test', filter: '^HK-', exclude: '过期', interval: 180, tolerance: 50 },
                { name: '美区组', type: 'fallback', proxies: ['US-01', 'US-02'], interval: 120 },
                { name: '综合出海', type: 'select', proxies: ['香港组', '美区组', 'DIRECT'] }
            ]
        });

        const clash = new ClashConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groupsConfig);
        const clashConfig = yaml.load(await clash.build());
        const hk = clashConfig['proxy-groups'].find(g => g.name === '香港组');
        const us = clashConfig['proxy-groups'].find(g => g.name === '美区组');
        const all = clashConfig['proxy-groups'].find(g => g.name === '综合出海');
        const nodeSelect = clashConfig['proxy-groups'].find(g => g.name === '🚀 节点选择');

        expect(hk.proxies).toEqual(['HK-01', 'HK-02']);
        expect(hk.interval).toBe(180);
        expect(hk.tolerance).toBe(50);
        expect(us.type).toBe('fallback');
        expect(us.proxies).toEqual(['US-01', 'US-02']);
        expect(all.proxies).toEqual(['香港组', '美区组', 'DIRECT']);
        expect(nodeSelect.proxies).toContain('香港组');
        expect(nodeSelect.proxies).toContain('美区组');
        expect(nodeSelect.proxies).toContain('综合出海');

        const singbox = new SingboxConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groupsConfig);
        await singbox.build();
        const sbHk = singbox.config.outbounds.find(o => o.tag === '香港组');
        const sbUs = singbox.config.outbounds.find(o => o.tag === '美区组');
        const sbAll = singbox.config.outbounds.find(o => o.tag === '综合出海');
        expect(sbHk).toMatchObject({ type: 'urltest', outbounds: ['HK-01', 'HK-02'], interval: '180s', tolerance: 50 });
        expect(sbUs).toMatchObject({ type: 'urltest', outbounds: ['US-01', 'US-02'], interval: '120s' });
        expect(sbAll.outbounds).toEqual(['香港组', '美区组', 'DIRECT']);

        const surge = new SurgeConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groupsConfig);
        const surgeText = await surge.build();
        expect(surgeText).toContain('香港组 = url-test, HK-01, HK-02, url=http://www.gstatic.com/generate_204, interval=180, tolerance=50');
        expect(surgeText).toContain('美区组 = fallback, US-01, US-02, url=http://www.gstatic.com/generate_204, interval=120');
        expect(surgeText).toContain('综合出海 = select, 香港组, 美区组, DIRECT');
    });

    it('supports disabling system groups and custom ordering in merge mode', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '专线落地', type: 'select', proxies: ['US-01', 'JP-01'] }
            ],
            disabled: ['Auto Select'],
            order: ['专线落地', 'Node Select', 'Fall Back']
        });

        const clash = new ClashConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groupsConfig);
        const clashConfig = yaml.load(await clash.build());
        const names = clashConfig['proxy-groups'].map(g => g.name);

        expect(names).not.toContain('⚡ 自动选择');
        expect(names.slice(0, 3)).toEqual(['专线落地', '🚀 节点选择', '🐟 漏网之鱼']);
        const nodeSelect = clashConfig['proxy-groups'].find(g => g.name === '🚀 节点选择');
        expect(nodeSelect.proxies).not.toContain('⚡ 自动选择');
    });

    it('supports strict replace mode and cleanly closes routes and sing-box DNS', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'replace',
            defaultGroup: '主代理',
            groups: [
                { name: '主代理', type: 'select', proxies: ['香港入口', '美国落地', 'DIRECT'] },
                { name: '香港入口', type: 'url-test', filter: '^HK-', exclude: '过期' },
                { name: '美国落地', type: 'select', filter: '^US-' }
            ]
        });

        const singbox = new SingboxConfigBuilder(NODES, 'balanced', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groupsConfig);
        await singbox.build();
        const sbGroupTags = singbox.config.outbounds
            .filter(o => o.type === 'selector' || o.type === 'urltest')
            .map(o => o.tag);
        expect(sbGroupTags).toEqual(['主代理', '香港入口', '美国落地']);
        expect(singbox.config.dns.servers[0].detour).toBe('主代理');
        expect(singbox.config.route.final).toBe('主代理');
        expect(singbox.config.route.rules.find(r => r.clash_mode === 'global').outbound).toBe('主代理');
        const cnRule = singbox.config.route.rules.find(r => Array.isArray(r.rule_set) && r.rule_set.includes('cn'));
        expect(cnRule.outbound).toBe('DIRECT');
        const googleRule = singbox.config.route.rules.find(r => Array.isArray(r.rule_set) && r.rule_set.includes('google'));
        expect(googleRule.outbound).toBe('主代理');

        const clash = new ClashConfigBuilder(NODES, 'balanced', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groupsConfig);
        const clashConfig = yaml.load(await clash.build());
        expect(clashConfig['proxy-groups'].map(g => g.name)).toEqual(['主代理', '香港入口', '美国落地']);
        expect(clashConfig.rules[clashConfig.rules.length - 1]).toBe('MATCH,主代理');
        expect(clashConfig.rules).toContain('RULE-SET,cn,DIRECT');
        expect(clashConfig.rules).toContain('RULE-SET,google,主代理');

        const surge = new SurgeConfigBuilder(NODES, 'balanced', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groupsConfig);
        const surgeText = await surge.build();
        expect(surgeText).toContain('FINAL,主代理');
        expect(surgeText).toContain('主代理 = select, 香港入口, 美国落地, DIRECT');
        expect(surgeText).not.toContain('🚀 节点选择 =');
    });

    it('rejects invalid group definitions, cycles, empty regex matches and invalid mode with HTTP 400', async () => {
        const app = createApp({ kv: new MemoryKVAdapter(), logger: console, config: {} });

        const cases = [
            { payload: JSON.stringify({ mode: 'invalid', groups: [] }), expected: 'mode' },
            { payload: JSON.stringify({ mode: 'replace', groups: [] }), expected: 'at least one group' },
            { payload: JSON.stringify({ mode: 'merge', groups: [{ name: '空组', type: 'url-test', filter: 'NO_MATCH_XYZ' }] }), expected: 'no matching proxies' },
            { payload: JSON.stringify({ mode: 'merge', groups: [{ name: '坏正则', type: 'select', filter: '[unclosed' }] }), expected: 'invalid regex' },
            {
                payload: JSON.stringify({
                    mode: 'merge',
                    groups: [
                        { name: 'A', type: 'select', proxies: ['B'] },
                        { name: 'B', type: 'select', proxies: ['A'] }
                    ]
                }),
                expected: 'cycle'
            }
        ];

        for (const testCase of cases) {
            const url = `http://example.com/singbox?config=${encodeURIComponent(NODES)}&proxy_groups=${encodeURIComponent(testCase.payload)}`;
            const res = await app.request(url);
            expect(res.status).toBe(400);
            expect(await res.text()).toContain(testCase.expected);
        }
    });

    it('supports includeAll with exclude and avoids cycle when a custom group references a system group', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '可用全量', type: 'url-test', includeAll: true, exclude: '过期' },
                { name: '包装选择', type: 'select', proxies: ['Node Select', 'DIRECT'] }
            ]
        });

        const singbox = new SingboxConfigBuilder(NODES, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groupsConfig);
        await singbox.build();

        const allValid = singbox.config.outbounds.find(o => o.tag === '可用全量');
        expect(allValid.outbounds).toEqual(['HK-01', 'HK-02', 'JP-01', 'US-01', 'US-02']);

        const wrapper = singbox.config.outbounds.find(o => o.tag === '包装选择');
        const nodeSelect = singbox.config.outbounds.find(o => o.tag === '🚀 节点选择');
        expect(wrapper.outbounds).toEqual(['🚀 节点选择', 'DIRECT']);
        // Must not inject 包装选择 back into 🚀 节点选择 to prevent a cycle.
        expect(nodeSelect.outbounds).not.toContain('包装选择');
        expect(nodeSelect.outbounds).toContain('可用全量');
    });

    it('keeps every sing-box outbound/route/dns reference valid in replace mode with group chains', async () => {
        const groupsConfig = JSON.stringify({
            mode: 'replace',
            defaultGroup: '日常出海',
            groups: [
                { name: '日常出海', type: 'select', proxies: ['美区落地', '香港入口', 'DIRECT'] },
                { name: '香港入口', type: 'url-test', filter: '^HK-', exclude: '过期' },
                { name: '美区落地', type: 'select', filter: '^US-' },
                { name: 'AI 专属', type: 'select', proxies: ['美区落地'] }
            ]
        });
        const chainConfig = JSON.stringify([
            { name: '香港进美区出', nodes: ['香港入口', '美区落地'] }
        ]);
        const customRules = [{ name: 'AI 专属', domain_suffix: 'openai.com' }];

        const singbox = new SingboxConfigBuilder(NODES, 'balanced', customRules, null, 'zh-CN', 'test');
        singbox.setProxyGroups(groupsConfig).setProxyChain(chainConfig);
        const config = await singbox.build();

        const tags = config.outbounds.map(o => o.tag);
        const tagSet = new Set(tags);
        expect(tags.length).toBe(tagSet.size);

        for (const outbound of config.outbounds) {
            if (outbound.detour) {
                expect(tagSet.has(outbound.detour)).toBe(true);
            }
            if (Array.isArray(outbound.outbounds)) {
                for (const member of outbound.outbounds) {
                    expect(tagSet.has(member)).toBe(true);
                }
            }
        }
        for (const server of config.dns?.servers || []) {
            if (server.detour) expect(tagSet.has(server.detour)).toBe(true);
        }
        expect(tagSet.has(config.route.final)).toBe(true);
        for (const rule of config.route.rules) {
            if (rule.outbound) expect(tagSet.has(rule.outbound)).toBe(true);
        }
        const aiRule = config.route.rules.find(r => Array.isArray(r.domain_suffix) && r.domain_suffix.includes('openai.com'));
        expect(aiRule.outbound).toBe('AI 专属');
    });
});
