const { load } = require('js-yaml');
const { bruToJsonV2 } = require('@usebruno/lang');

// The pinned shared grammar's meta and settings tags accept the same
// dictionary, but meta does not supply the default timeout. Probe raw
// settings in one shared parse; embedded tags stay in their original blocks.
function hasExplicitZeroTimeout(source, format) {
  if (format === 'yml') {
    return load(source)?.settings?.timeout === 0;
  }
  const probeSource = source.replace(/\b(meta|settings)(?=[ \t]*\{)/g,
    (_match, tag) => tag === 'settings' ? 'meta' : 'app');
  const timeout = bruToJsonV2(probeSource).meta?.timeout;

  return timeout !== undefined && parseInt(String(timeout), 10) === 0;
}

module.exports = { hasExplicitZeroTimeout };
