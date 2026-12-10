/**
 * modules/marketDynamics/aiJson.js
 *
 * Asks the AI one question and reads its JSON answer.
 * Used by every step of the new Market Dynamics (MD_V2), so all of them read answers the same way.
 *
 *   const { askJson } = require('./aiJson');
 *   const answer = await askJson(promptText, { max_tokens: 300 });   // object, or null when there is no usable answer
 */

const { callLLM } = require('../llmClient');

/** Finds the first {...} block in the AI's reply and reads it. Returns null when it cannot. */
function readJson(raw) {
  const text = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1).replace(/[\u0000-\u001F]+/g, ' '));
      } catch (e) {
        return null;
      }
    }
  }
  return null;
}

/**
 * Sends one prompt and returns the JSON answer as an object.
 * Returns null when the AI fails or gives no readable JSON (the caller decides what to do then).
 */
async function askJson(prompt, { max_tokens = 400, temperature = 0, timeout = 90000 } = {}) {
  try {
    const raw = await callLLM([
      { role: 'system', content: 'You only respond with valid JSON, nothing else.' },
      { role: 'user', content: prompt },
    ], { temperature, max_tokens, timeout });
    return readJson(raw);
  } catch (e) {
    console.log(`  [MD2] AI call failed: ${e.message}`);
    return null;
  }
}

module.exports = { askJson, readJson };
