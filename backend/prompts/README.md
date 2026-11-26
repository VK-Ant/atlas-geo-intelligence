# Custom Prompts

Drop `.json` files here to add domain-specific personalities.
The agent auto-loads them on startup — no code changes needed.

## File Format

```json
{
  "id": "my-domain",
  "name": "My Domain Expert",
  "icon": "🔬",
  "description": "Short description for the UI dropdown",
  "system_prompt": "You are a... (full system prompt here)",
  "greeting": "Hello! I'm your... (first message shown in chat)",
  "is_default": false
}
```

## Rules

- One `.json` file per domain
- `id` must be unique across all prompt files
- Set `is_default: true` on exactly one file (the fallback)
- Keep `system_prompt` voice-friendly (no markdown instructions)
- The frontend shows all prompts as selectable domains
- Switching domain clears chat history

## Examples Included

- `general.json` — General chatbot (default)
- `healthcare.json` — Medical information
- `finance.json` — Financial guidance
- `legal.json` — Legal awareness
- `tutor.json` — Study companion
- `coding.json` — Programming help
