import { describe, expect, it } from 'vitest';
import { getMissingProfileFields, isProfileComplete } from '../../src/services/profileCompleteness';

describe('profile completeness', () => {
  it('evaluates profile completeness strictly across name, age, city, and interests', () => {
    expect(
      getMissingProfileFields({ name: '', age: null, city: '', interests: [] })
    ).toEqual(['name', 'age', 'city', 'interests']);

    expect(
      getMissingProfileFields({ name: 'A', age: 15, city: 'Stockholm', interests: ['Fika'] })
    ).toEqual(['name', 'age']);

    expect(
      isProfileComplete({
        name: 'Sara',
        age: 29,
        city: 'Stockholm',
        interests: ['Coffee / Fika'],
      })
    ).toBe(true);
  });
});
