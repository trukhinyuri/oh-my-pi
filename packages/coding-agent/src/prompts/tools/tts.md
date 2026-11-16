Generate a speech audio file from text and write it to output_path.

Models are selected through the speech role and its fallback chain:
- local-inference: on-device neural TTS (Kokoro-82M via the bundled ONNX runtime)
  - no network; always WAV/PCM16
  - voice set by tts.localVoice — {{localVoices}}
- xai-tts: xAI Grok Voice; MP3 or WAV
  - built-in voices: {{xaiVoices}}; custom voice IDs accepted
- openai-speech: the selected model's compatible cloud endpoint; MP3 or WAV
  - voice_id is forwarded only when explicitly set
- mistral-speech: Mistral Voxtral TTS directly at api.mistral.ai; MP3 or WAV
  - voice_id is required: use an explicit id returned by GET /v2/audio/voices?type=preset or an already saved workspace voice; never invent or clone one
  - language is not accepted; a candidate without voice_id or with unsupported options is skipped

Ordering and output:
- sample_rate and bit_rate are supported only by xai-tts, not other cloud backends.
- MP3 request: unconfigured cloud candidates are tried before unconfigured local candidates; explicitly configured speech candidates keep their order.
- Chain reaches local for a non-WAV path → output is written to the sibling .wav file.
- Cloud codec is inferred from the output_path suffix.
- Max {{maxLength}} characters.
