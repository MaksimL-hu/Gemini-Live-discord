import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DISCORD_TOKEN = 'test-token';
process.env.GEMINI_API_KEY = 'test-key';
process.env.GOOGLE_GENAI_API_VERSION = 'v1';
process.env.GEMINI_VOICE_NAME = 'Achernar';
process.env.GEMINI_LANGUAGE_CODE = 'ru-RU';
delete process.env.GOOGLE_GEMINI_BASE_URL;

const { GeminiLiveSessionManager } = await import('../src/services/gemini/live-session-manager.js');

test('passes the configured voice and language to Gemini Live', () => {
  const manager = new GeminiLiveSessionManager({ guildId: 'guild', log: () => {} });
  assert.deepEqual(manager.buildLiveConfig().speechConfig, {
    languageCode: 'ru-RU',
    voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Achernar' } },
  });
});

test('uses the Gemini Live v1beta WebSocket route', async () => {
  const manager = new GeminiLiveSessionManager({ guildId: 'guild', log: () => {} });
  const intercepted = new Error('test socket intercepted');
  let endpoint;

  manager.ai.live.webSocketFactory = {
    create(url) {
      endpoint = new URL(url);
      throw intercepted;
    },
  };

  await assert.rejects(manager.connect(), (error) => error === intercepted);
  assert.equal(endpoint?.protocol, 'wss:');
  assert.equal(endpoint.hostname, 'generativelanguage.googleapis.com');
  assert.equal(
    endpoint.pathname.replace(/^\/+/, '/'),
    '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  );
});
