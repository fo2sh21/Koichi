const OPENER = String.raw`^(?:(?:please|and|also|so|then|now|next|ok|okay|fine|just)[,:]?\s+)*`;
const TASK_VERB = String.raw`(?:add|change|run|fix|update|read|show|look|explain|list|implement|write|create|rename|refactor|remove|delete|find|check|tell|describe|build|commit|review|give|switch|keep (?:it|this|that|them))`;
const TASK = new RegExp(`${OPENER}${TASK_VERB}\\b`, "i");
// Decisions often open with a verb too ("Cap the page at 100", "Store only sha256(token)"), so only these lead verbs count, and a standing marker overrides them.
const STANDING = /\b(?:always|never|from now on|from here on|going forward|by default|whenever|(?:before|after|on|for|with) every|every time|each time)\b/i;
const QUOTED = /"[^"]*"|“[^”]*”/g;

export function isTaskRequest(sentence: string): boolean {
  const own = sentence.replace(QUOTED, " ").trim();
  return TASK.test(own) && !STANDING.test(own);
}
