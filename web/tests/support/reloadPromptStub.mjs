// Reloads at once, and keeps what the page would have said.
export function reloadWhenIdle(run, message) { (globalThis.__reloads ??= []).push(message); run(); }
