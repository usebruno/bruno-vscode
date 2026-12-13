// Match the pinned filestore's YAML.parse semantics and version.
const { parse } = require('yaml');
const { bruToJsonV2 } = require('@usebruno/lang');

// The pinned shared grammar's meta and settings tags accept the same
// dictionary, but meta does not supply the default timeout. Probe raw
// settings in one shared parse; embedded tags stay in their original blocks.
function hasExplicitZeroTimeout(source, format) {
  // Escaped keys can spell timeout without the literal substring.
  if (!source.includes('timeout') && !source.includes('\\')) {
    return false;
  }
  if (format === 'yml') {
    // Recovery only runs when filestore already normalized the value to zero.
    // An explicitly supplied scalar (including a quoted zero) is not omission.
    return Object.prototype.hasOwnProperty.call(parse(source)?.settings ?? {}, 'timeout');
  }
  const probeSource = source.replace(/\b(meta|settings)(?=[ \t]*\{)/g,
    (_match, tag) => tag === 'settings' ? 'meta' : 'app');

  // Filestore already parsed numeric zero. The raw dictionary preserves
  // quotes around values, so only check whether the source supplied the key.
  return Object.prototype.hasOwnProperty.call(bruToJsonV2(probeSource).meta ?? {}, 'timeout');
}

module.exports = { hasExplicitZeroTimeout };
