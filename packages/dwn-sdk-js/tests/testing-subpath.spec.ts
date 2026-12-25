import type { GenerateRecordsWriteInput, Persona } from './testing.js';

import { describe, expect, it } from 'bun:test';

import * as rootExports from '../src/index.js';
import * as testingExports from './testing.js';

describe('@enbox/dwn-sdk-js/testing barrel', () => {
  it('exposes test helpers from tests/testing.ts and excludes them from src/index.ts', async () => {
    expect('TestDataGenerator' in rootExports).toBe(false);
    expect('Poller' in rootExports).toBe(false);
    expect('defaultTestModuleDefinition' in rootExports).toBe(false);

    expect(testingExports.TestDataGenerator).toBeDefined();
    expect(testingExports.Poller).toBeDefined();
    expect(testingExports.defaultTestModuleDefinition).toBeDefined();

    const persona: Persona = await testingExports.TestDataGenerator.generatePersona();
    expect(persona.did).toBeTruthy();

    const writeInput: GenerateRecordsWriteInput = { author: persona };
    const { message } = await testingExports.TestDataGenerator.generateRecordsWrite(writeInput);
    expect(message.recordId).toBeTruthy();
  });
});
