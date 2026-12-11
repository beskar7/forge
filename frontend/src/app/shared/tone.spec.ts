import { conditionTone, toneOf } from './tone';

describe('toneOf', () => {
  it('maps API states regardless of case and separators', () => {
    expect(toneOf('Available')).toBe('idle');
    expect(toneOf('InUse')).toBe('claimed');
    expect(toneOf('in-use')).toBe('claimed');
    expect(toneOf('Provisioned')).toBe('ready');
    expect(toneOf('Inspecting')).toBe('progress');
    expect(toneOf('Cleaning')).toBe('progress');
    expect(toneOf('Error')).toBe('error');
  });

  it('never guesses unknown states', () => {
    expect(toneOf('SomethingNew')).toBe('unknown');
    expect(toneOf(undefined)).toBe('unknown');
    expect(toneOf('')).toBe('unknown');
  });
});

describe('conditionTone', () => {
  it('honours polarity', () => {
    expect(conditionTone('True')).toBe('ready');
    expect(conditionTone('False')).toBe('error');
    expect(conditionTone('True', false)).toBe('warning');
    expect(conditionTone('False', false)).toBe('ready');
    expect(conditionTone('Unknown')).toBe('unknown');
  });
});
