'use strict';

// Match the runner's ordered JSON so engine fixtures exercise the real Check contract.
function checkReply({ checks = [{ name: 'test', run: 'make test' }], prompt = '', failures = [], head = 'a'.repeat(40) } = {}) {
  const only = /--only['"]? ['"]?(\d+(?:,\d+)*)/.exec(prompt)?.[1].split(',').map(Number);
  const results = checks.flatMap(({ name, run }, index) => {
    if (only && !only.includes(index + 1)) return [];
    const failure = failures.find((entry) => entry.check === name);
    return [{ name, command: run, exitCode: failure ? 1 : 0, timedOut: false, durationMs: 1,
      outputTail: failure?.output || '', ...(failure?.files ? { files: failure.files } : {}) }];
  });
  return { ok: true, passed: results.every(({ exitCode }) => exitCode === 0), head, checks: results };
}

module.exports = { checkReply };
