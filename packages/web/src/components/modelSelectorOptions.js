export function optionKey(providerId, modelId) {
  return `${providerId}::${modelId}`;
}

export function parseOptionKey(value) {
  const separatorIndex = value.indexOf('::');
  if (separatorIndex === -1) return null;
  return {
    providerId: value.slice(0, separatorIndex),
    modelId: value.slice(separatorIndex + 2),
  };
}
