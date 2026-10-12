// Explicit feature dependencies fail at initialization, never as a silent event no-op.
export function requirePorts(owner, ports, names) {
  const selected = {};
  for (const name of names) {
    if (typeof ports?.[name] !== 'function') {
      throw new TypeError(`${owner}: missing required port ${name}`);
    }
    selected[name] = ports[name];
  }
  return Object.freeze(selected);
}
