import { describe, expect, it } from 'vitest';
import { defaultSettings, missingSettings, settingsSchema } from '../../../src/core/application/settings.ts';

describe('settings', () => {
  it('should fill every default when the file is empty', () => {
    // Arrange / Act
    const settings = defaultSettings();
    // Assert
    expect(settings.tracker.devApplicationTypes).toEqual(['stash']);
    expect(settings.compare.engine).toBe('auto');
    expect(settings.documents.include).toEqual(['*.docx']);
    expect(settingsSchema.parse(settings)).toEqual(settings);
  });

  it('should name what is missing when connections and pattern are empty', () => {
    // Arrange / Act / Assert
    expect(missingSettings(defaultSettings())).toEqual(['Issue tracker URL', 'Code host URL', 'Title prefix', 'Document types']);
  });

  it('should reject a base URL that is not http or https', () => {
    // Arrange / Act
    const result = settingsSchema.safeParse({ tracker: { baseUrl: 'ftp://x' } });
    // Assert
    expect(result.success).toBe(false);
  });
});
