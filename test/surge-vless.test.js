import { describe, it, expect } from 'vitest';
import { SurgeConfigBuilder } from '../src/builders/SurgeConfigBuilder.js';

const UUID = '580ef251-af2b-49f4-aea4-56a8a8f7a391';

async function buildProxyLine(link) {
    const builder = new SurgeConfigBuilder(link, 'minimal', [], null, 'zh-CN', null, false);
    const result = await builder.build();
    const section = result.match(/\[Proxy\]([\s\S]*?)(?=\n\[Proxy Group\])/)[1];
    return section.split('\n').find(line => line.includes('= vless,'));
}

describe('Surge VLESS conversion', () => {
    it('maps WebSocket host regardless of Host header casing', async () => {
        const line = await buildProxyLine(
            `vless://${UUID}@example.com:443?security=tls&type=ws&host=cdn.example.com&path=/vless&sni=example.com#WS-Node`
        );
        expect(line).toContain('ws=true');
        expect(line).toContain('ws-path=/vless');
        expect(line).toContain('ws-headers=Host:cdn.example.com');
        expect(line).not.toContain('undefined');
    });

    it('maps XHTTP path, host and mode', async () => {
        const line = await buildProxyLine(
            `vless://${UUID}@example.com:443?security=tls&type=xhttp&host=cdn.example.com&path=/xhttp&mode=stream-one#XHTTP-Node`
        );
        expect(line).toContain('xhttp=true');
        expect(line).toContain('xhttp-path=/xhttp');
        expect(line).toContain('xhttp-host=cdn.example.com');
        expect(line).toContain('xhttp-mode=stream-one');
        expect(line).not.toContain('Unsupported');
    });

    it('maps gRPC service name and VLESS encryption', async () => {
        const line = await buildProxyLine(
            `vless://${UUID}@example.com:443?security=tls&type=grpc&serviceName=gun&encryption=mlkem768x25519plus.native.1rtt.key#GRPC-Node`
        );
        expect(line).toContain('grpc=true');
        expect(line).toContain('grpc-service-name=gun');
        expect(line).toContain('encryption=mlkem768x25519plus.native.1rtt.key');
    });

    it('maps HTTPUpgrade transport', async () => {
        const line = await buildProxyLine(
            `vless://${UUID}@example.com:443?security=tls&type=httpupgrade&host=cdn.example.com&path=/up#HU-Node`
        );
        expect(line).toContain('ws-http-upgrade=true');
        expect(line).toContain('ws-path=/up');
        expect(line).toContain('ws-headers=Host:cdn.example.com');
    });
});
