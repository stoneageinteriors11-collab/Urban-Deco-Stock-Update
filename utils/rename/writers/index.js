/**
 * Which writer makes the new titles and descriptions. SEO_WRITER=templates (default).
 * To add AI: create ./ai.js exporting { id: 'ai', async write(facts) } with the same
 * fields as templates.js, add it here and set SEO_WRITER=ai. Nothing else changes.
 */
const WRITERS = { templates: require('./templates') };

function getWriter(id = process.env.SEO_WRITER || 'templates') {
  const w = WRITERS[id];
  if (!w) throw new Error(`Unknown SEO_WRITER "${id}". Available: ${Object.keys(WRITERS).join(', ')}`);
  return w;
}

module.exports = { getWriter };
