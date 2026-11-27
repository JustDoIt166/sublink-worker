import { describe, expect, it } from 'vitest';
import { PREDEFINED_RULE_SETS } from '../src/config/rules.js';
import { generateRules, getOutbounds } from '../src/config/ruleGenerators.js';
import { emitClashRules } from '../src/builders/helpers/clashConfigUtils.js';

describe('rule dispatch order', () => {
  it('preserves the selected rule order in generated rules and outbounds', () => {
    const selected = ['Non-China', 'Google', 'Location:CN'];

    expect(generateRules(selected).map(rule => rule.outbound)).toEqual(selected);
    expect(getOutbounds(selected)).toEqual(selected);
  });

  it('includes domestic and foreign routing in every predefined preset', () => {
    Object.values(PREDEFINED_RULE_SETS).forEach(preset => {
      expect(preset).toEqual(expect.arrayContaining(['Location:CN', 'Non-China']));
    });
  });

  it('keeps each rule together when emitting the final Clash chain', () => {
    const rules = generateRules(['Non-China', 'Google', 'Location:CN']);
    const output = emitClashRules(rules, key => ({
      'outboundNames.Non-China': 'FOREIGN',
      'outboundNames.Google': 'GOOGLE',
      'outboundNames.Location:CN': 'DOMESTIC'
    }[key]));

    expect(output.findIndex(line => line.includes('geolocation-!cn')))
      .toBeLessThan(output.findIndex(line => line.includes('google,')));
    expect(output.findIndex(line => line.includes('google,')))
      .toBeLessThan(output.findIndex(line => line.includes('geolocation-cn')));
  });

  it('can interleave custom and predefined rules with explicit tokens', () => {
    const rules = generateRules(
      ['Location:CN', 'Non-China'],
      [{ name: 'LAN', domain_suffix: ['lan'] }],
      ['rule:Non-China', 'custom:0', 'rule:Location:CN']
    );
    expect(rules.map(rule => rule.outbound)).toEqual(['Non-China', 'LAN', 'Location:CN']);
  });

  it('does not append no-resolve to GeoIP rule sets', () => {
    const output = emitClashRules([
      { outbound: 'Cloudflare', ip_rules: ['cloudflare'] }
    ], () => 'cf');
    expect(output).toEqual(['RULE-SET,cloudflare-ip,cf']);
  });
});
