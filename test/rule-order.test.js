import { describe, expect, it } from 'vitest';
import { PREDEFINED_RULE_SETS } from '../src/config/rules.js';
import { generateRules, getOutbounds } from '../src/config/ruleGenerators.js';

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
});
