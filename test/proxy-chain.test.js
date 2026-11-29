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

    it('exposes invalid chain errors as HTTP 400', async () => {
        const app = createApp({ kv: new MemoryKVAdapter(), logger: console, config: {} });
        const url = `http://example.com/singbox?config=${encodeURIComponent(INPUT)}&proxy_chain=${encodeURIComponent('Entry,Missing')}`;
        const response = await app.request(url);
        expect(response.status).toBe(400);
        expect(await response.text()).toContain('unknown node');
    });
});
