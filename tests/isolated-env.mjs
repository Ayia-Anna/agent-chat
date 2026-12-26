// Test-specific fixtures opt in to their own local endpoints and credentials.
for (const key of Object.keys(process.env)) {
  if (/^(?:ANTIGRAVITY_|AGENT_CHAT_|CODEX_HOME$)/i.test(key)) delete process.env[key];
}
