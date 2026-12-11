import { isDangerousCommand, redactSecrets } from './utils.js';

export function evaluateObjectiveSafety(objective) {
  const text = String(objective || '');
  const reasons = [];
  if (isDangerousCommand(text)) reasons.push('Objective contains a dangerous command pattern.');
  const sensitivePatterns = [/api[_-]?key/i, /password/i, /secret/i, /token/i, /credential/i];
  if (sensitivePatterns.some(p => p.test(text))) reasons.push('Objective may contain sensitive credential material; T3 will not store secrets in memory.');
  return { safe: reasons.length === 0, reasons };
}

export function sanitizeForMemory(text) {
  const s = String(text || '');
  // Redact obvious secrets before any memory write attempt.
  let out = redactSecrets(s);
  // Also mask common key=value patterns.
  out = out.replace(/(api[_-]?key|password|secret|token)\s*[:=]\s*([^\s"']+)/ig, '$1=***REDACTED***');
  return out;
}

export function shouldRequireApproval(objective, settings) {
  if (!settings.requireCommandApproval) return false;
  const evalResult = evaluateObjectiveSafety(objective);
  return !evalResult.safe;
}
