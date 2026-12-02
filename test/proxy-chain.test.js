import { describe, expect, it } from 'vitest';
import yaml from 'js-yaml';
import { SingboxConfigBuilder } from '../src/builders/SingboxConfigBuilder.js';
import { ClashConfigBuilder } from '../src/builders/ClashConfigBuilder.js';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';
import { createApp } from '../src/app/createApp.jsx';
import { MemoryKVAdapter } from '../src/adapters/kv/memoryKv.js';

const INPUT = [
    'ss://YWVzLTI1Ni1nY206cHc=@entry.example:443#Entry',
    'ss://YWVzLTI1Ni1nY206cHc=@relay.example:443#Relay',
    'ss://YWVzLTI1Ni1nY206cHc=@exit.example:443#Exit'
].join('\n');

const MULTI_NODE_INPUT = [
    'ss://YWVzLTI1Ni1nY206cHc=@hk1.example:443#HK-01',
    'ss://YWVzLTI1Ni1nY206cHc=@hk2.example:443#HK-02',
    'ss://YWVzLTI1Ni1nY206cHc=@jp1.example:443#JP-Relay',
    'ss://YWVzLTI1Ni1nY206cHc=@us1.example:443#US-01',
    'ss://YWVzLTI1Ni1nY206cHc=@us2.example:443#US-02'
].join('\n');

describe('proxy chains', () => {
    it('emits sing-box detours in traffic order', async () => {
        const builder = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test');
        builder.setProxyChain('Entry,Relay,Exit');
        await builder.build();
        expect(builder.config.outbounds.find(o => o.tag === 'Relay').detour).toBe('Entry');
        expect(builder.config.outbounds.find(o => o.tag === 'Exit').detour).toBe('Relay');
    });

    it('emits Mihomo dialer-proxy fields', async () => {
        const builder = new ClashConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        builder.setProxyChain(JSON.stringify(['Entry', 'Relay', 'Exit']));
        const config = yaml.load(await builder.build());
        expect(config.proxies.find(p => p.name === 'Relay')['dialer-proxy']).toBe('Entry');
        expect(config.proxies.find(p => p.name === 'Exit')['dialer-proxy']).toBe('Relay');
    });

    it('emits Surge underlying-proxy fields', async () => {
        const builder = new SurgeConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'surge');
        builder.setProxyChain('Entry,Relay,Exit');
        const config = await builder.build();
        expect(config).toContain('Relay = ss, relay.example, 443, encrypt-method=aes-256-gcm, password=pw, underlying-proxy=Entry');
        expect(config).toContain('Exit = ss, exit.example, 443, encrypt-method=aes-256-gcm, password=pw, underlying-proxy=Relay');
    });

    it('preserves a native Clash chain when converting formats', async () => {
        const input = `proxies:\n  - name: Entry\n    type: ss\n    server: entry.example\n    port: 443\n    cipher: aes-256-gcm\n    password: pw\n  - name: Exit\n    type: ss\n    server: exit.example\n    port: 443\n    cipher: aes-256-gcm\n    password: pw\n    dialer-proxy: Entry`;
        const builder = new SingboxConfigBuilder(input, 'minimal', [], null, 'zh-CN', 'test');
        await builder.build();
        expect(builder.config.outbounds.find(o => o.tag === 'Exit').detour).toBe('Entry');
    });

    it('supports proxy group as chain entry across sing-box, clash and surge', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '🇭🇰 香港入口', type: 'url-test', proxies: ['HK-01', 'HK-02'] }
            ]
        });
        const chain = JSON.stringify([
            { name: '香港进美区出', nodes: ['🇭🇰 香港入口', 'US-01'], enabled: true }
        ]);

        const singbox = new SingboxConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groups).setProxyChain(chain);
        await singbox.build();
        expect(singbox.config.outbounds.find(o => o.tag === 'US-01').detour).toBe('🇭🇰 香港入口');
        expect(singbox.config.outbounds.find(o => o.tag === '🇭🇰 香港入口').type).toBe('urltest');

        const clash = new ClashConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groups).setProxyChain(chain);
        const clashConfig = yaml.load(await clash.build());
        expect(clashConfig.proxies.find(p => p.name === 'US-01')['dialer-proxy']).toBe('🇭🇰 香港入口');

        const surge = new SurgeConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groups).setProxyChain(chain);
        const surgeConfig = await surge.build();
        expect(surgeConfig).toContain('US-01 = ss, us1.example, 443, encrypt-method=aes-256-gcm, password=pw, underlying-proxy=🇭🇰 香港入口');
    });

    it('expands target group to apply chain to every leaf proxy inside it', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '香港入口', type: 'url-test', proxies: ['HK-01', 'HK-02'] },
                { name: '美国落地', type: 'select', proxies: ['US-01', 'US-02', 'DIRECT'] }
            ]
        });
        const chain = JSON.stringify([
            { name: '组对组链', nodes: ['香港入口', '美国落地'] }
        ]);

        const singbox = new SingboxConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groups).setProxyChain(chain);
        await singbox.build();
        expect(singbox.config.outbounds.find(o => o.tag === 'US-01').detour).toBe('香港入口');
        expect(singbox.config.outbounds.find(o => o.tag === 'US-02').detour).toBe('香港入口');
        expect(singbox.config.outbounds.find(o => o.tag === 'HK-01').detour).toBeUndefined();

        const clash = new ClashConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groups).setProxyChain(chain);
        const clashConfig = yaml.load(await clash.build());
        expect(clashConfig.proxies.find(p => p.name === 'US-01')['dialer-proxy']).toBe('香港入口');
        expect(clashConfig.proxies.find(p => p.name === 'US-02')['dialer-proxy']).toBe('香港入口');
    });

    it('supports multi-hop mixed group and node chains and skips disabled chains', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '香港入口', type: 'url-test', proxies: ['HK-01', 'HK-02'] },
                { name: '美国落地', type: 'select', proxies: ['US-01', 'US-02'] }
            ]
        });
        const chain = JSON.stringify([
            { name: '三级混合链', nodes: ['香港入口', 'JP-Relay', '美国落地'], enabled: true },
            { name: '已停用链路', nodes: ['US-01', 'HK-01'], enabled: false }
        ]);

        const singbox = new SingboxConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groups).setProxyChain(chain);
        await singbox.build();
        expect(singbox.config.outbounds.find(o => o.tag === 'JP-Relay').detour).toBe('香港入口');
        expect(singbox.config.outbounds.find(o => o.tag === 'US-01').detour).toBe('JP-Relay');
        expect(singbox.config.outbounds.find(o => o.tag === 'US-02').detour).toBe('JP-Relay');
        expect(singbox.config.outbounds.find(o => o.tag === 'HK-01').detour).toBeUndefined();
    });

    it('detects combined cycles across chain edges and group membership', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '循环入口组', type: 'select', proxies: ['HK-01', 'US-01'] }
            ]
        });
        const builder = new SingboxConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'test');
        builder.setProxyGroups(groups).setProxyChain(JSON.stringify(['循环入口组', 'US-01']));
        await expect(builder.build()).rejects.toThrow('cycle');
    });

    it('detects indirect cycles through nested groups', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: '子组', type: 'select', proxies: ['US-01'] },
                { name: '父入口组', type: 'select', proxies: ['HK-01', '子组'] }
            ]
        });
        const builder = new ClashConfigBuilder(MULTI_NODE_INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        builder.setProxyGroups(groups).setProxyChain(JSON.stringify(['父入口组', 'JP-Relay', 'US-01']));
        await expect(builder.build()).rejects.toThrow('cycle');
    });

    it('rejects reserved policies like DIRECT and REJECT in proxy_chain', async () => {
        const directBuilder = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test');
        directBuilder.setProxyChain('DIRECT,Exit');
        await expect(directBuilder.build()).rejects.toThrow('reserved policy');

        const rejectBuilder = new ClashConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        rejectBuilder.setProxyChain('Entry,REJECT');
        await expect(rejectBuilder.build()).rejects.toThrow('reserved policy');
    });

    it('rejects chains referencing proxies filtered out by target client', async () => {
        const xhttpInput = [
            'ss://YWVzLTI1Ni1nY206cHc=@entry.example:443#Entry',
            'vless://351c9981-04b6-4103-aa4b-864aa9c91469@exit.example:443?encryption=none&security=tls&type=xhttp&path=%2Fx#XhttpExit'
        ].join('\n');

        const singbox = new SingboxConfigBuilder(xhttpInput, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyChain('Entry,XhttpExit');
        await expect(singbox.build()).rejects.toThrow('unsupported by target client');
    });

    it('adds requested node groups to every supported output', async () => {
        const groups = JSON.stringify([{ name: '我的出口', type: 'select', proxies: ['Entry', 'Exit'] }]);

        const singbox = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test');
        singbox.setProxyGroups(groups);
        await singbox.build();
        expect(singbox.config.outbounds.find(o => o.tag === '我的出口').outbounds).toEqual(['Entry', 'Exit']);

        const clash = new ClashConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'mihomo');
        clash.setProxyGroups(groups);
        const clashConfig = yaml.load(await clash.build());
        expect(clashConfig['proxy-groups'].find(g => g.name === '我的出口').proxies).toEqual(['Entry', 'Exit']);

        const surge = new SurgeConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groups);
        expect(await surge.build()).toContain('我的出口 = select, Entry, Exit');
    });

    it('rejects unknown nodes and cycles', async () => {
        const unknown = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test');
        unknown.setProxyChain('Entry,Missing');
        await expect(unknown.build()).rejects.toThrow('unknown node');

        const cycle = new SingboxConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'test');
        cycle.setProxyChain(JSON.stringify([['Entry', 'Relay'], ['Relay', 'Entry']]));
        await expect(cycle.build()).rejects.toThrow('cycle');
    });

    it('exposes invalid chain errors as HTTP 400 across endpoints', async () => {
        const app = createApp({ kv: new MemoryKVAdapter(), logger: console, config: {} });
        for (const path of ['/singbox', '/clash', '/surge']) {
            const url = `http://example.com${path}?config=${encodeURIComponent(INPUT)}&proxy_chain=${encodeURIComponent('Entry,Missing')}`;
            const response = await app.request(url);
            expect(response.status).toBe(400);
            expect(await response.text()).toContain('unknown node');
        }
    });

    it('rejects Surge underlying-proxy names containing commas or newlines', async () => {
        const groups = JSON.stringify({
            mode: 'merge',
            groups: [
                { name: 'Bad,Group', type: 'select', proxies: ['Entry'] }
            ]
        });
        const surge = new SurgeConfigBuilder(INPUT, 'minimal', [], null, 'zh-CN', 'surge');
        surge.setProxyGroups(groups).setProxyChain(JSON.stringify(['Bad,Group', 'Exit']));
        await expect(surge.build()).rejects.toThrow('unsupported character');
    });
});
