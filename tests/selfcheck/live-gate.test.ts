import { describe, expect, it } from 'vitest';
import { ScriptedInferenceRunner } from '../kit/scripted-inference.js';
import { createE2eServerOptions } from '../kit/server-launcher.js';

describe('E2E @live server launcher routing', () => {
  it('uses ScriptedInferenceRunner by default when E2E_LIVE is unset', () => {
    const config = createE2eServerOptions({});
    expect(config.mode).toBe('scripted');
    expect(config.buildOptions.inferenceRunner).toBeInstanceOf(
      ScriptedInferenceRunner,
    );
    expect(config.buildOptions.storageMode).toBe('memory');
  });

  it('omits scripted inferenceRunner when E2E_LIVE=1 so buildServer uses real ClaudeSdkInferenceRunner', () => {
    const config = createE2eServerOptions({
      E2E_LIVE: '1',
      BOTS_LLM_MODEL: 'claude-sonnet-4-6',
      ANTHROPIC_BASE_URL: 'https://api.anthropic.example.test',
    });
    expect(config.mode).toBe('live-sdk');
    expect(config.buildOptions.inferenceRunner).toBeUndefined();
    expect(config.buildOptions.env.BOTS_LLM_MODEL).toBe('claude-sonnet-4-6');
    expect(config.buildOptions.env.ANTHROPIC_BASE_URL).toBe(
      'https://api.anthropic.example.test',
    );
  });
});
